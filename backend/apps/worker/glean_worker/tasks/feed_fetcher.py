"""
Feed fetcher tasks.

Background tasks for fetching and parsing RSS feeds.
"""

import asyncio
import os
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from glean_core import get_logger
from glean_core.article_jobs import queue_public_article
from glean_core.feed_jobs import FEED_QUEUE_EXPIRY_SECONDS, feed_job_id
from glean_core.published_at import effective_published_at, publication_time_was_replaced
from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus
from glean_core.services import TypedConfigService
from glean_database.models import Entry, Feed, FeedSourceType, FeedStatus, Subscription
from glean_database.session import get_session_context
from glean_rss import FetchOptions, fetch_feed, fetch_page_content, parse_feed, postprocess_html
from glean_rss.article_request import ARTICLE_USER_AGENT
from glean_vector.config import is_active_embedding_model, is_active_vector_backend

from ._vector_client import ensure_vector_client
from .article_fetch import ARTICLE_FETCH_BATCH_SIZE

logger = get_logger(__name__)

MAX_ENTRIES_PER_FETCH = 100
MAX_FULLTEXT_PER_FETCH = 10


def _is_duplicate_feed_guid_error(error: IntegrityError) -> bool:
    """Check whether IntegrityError is caused by uq_feed_guid violation."""
    return "uq_feed_guid" in str(getattr(error, "orig", error))


async def _is_vectorization_enabled(session: AsyncSession) -> bool:
    """Check if vectorization is enabled and healthy."""
    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)
    return (
        config.enabled
        and is_active_vector_backend(
            config.vector_backend,
            config.vector_store_fingerprint,
        )
        and is_active_embedding_model(
            config.model_fingerprint,
            provider=config.provider,
            model=config.model,
            dimension=config.dimension,
            base_url=config.base_url,
        )
        and config.status
        in (
            VectorizationStatus.IDLE,
            VectorizationStatus.REBUILDING,
        )
    )


async def _should_embed_entries(ctx: dict[str, Any], session: AsyncSession) -> bool:
    """Return whether new entries should enqueue embedding jobs.

    A worker is intentionally allowed to start while the vector backend is
    unavailable.  Recover the app-scoped client on demand here so a transient
    startup failure does not disable embedding generation for the lifetime of
    the worker process.
    """
    if not await _is_vectorization_enabled(session):
        return False

    vector_client, vector_error = ensure_vector_client(ctx)
    if vector_client is None:
        logger.warning(
            "Vector backend unavailable while fetching feed; entries will remain pending",
            extra={"error": vector_error},
        )
        return False
    return True


async def fetch_feed_task(ctx: dict[str, Any], feed_id: str) -> dict[str, str | int]:
    """
    Fetch and parse a single RSS feed.

    Args:
        ctx: Worker context.
        feed_id: Feed identifier to fetch.

    Returns:
        Dictionary with fetch results.
    """
    logger.info("Starting feed fetch", extra={"feed_id": feed_id})

    # Collect entry IDs for embedding; enqueue AFTER the transaction commits
    # so the embedding worker can see the newly inserted entries.
    pending_embedding_ids: list[str] = []
    new_article_ids: list[tuple[str, bool]] = []
    public_article_ids: list[str] = []
    use_firecrawl = bool(os.getenv("GLEAN_FIRECRAWL_URL"))
    article_subscriptions: list[tuple[str, bool]] = []
    fetch_result_dict: dict[str, str | int] = {"status": "error", "message": "Unknown"}

    async with get_session_context() as session:
        try:
            # Get feed from database
            stmt = select(Feed).where(Feed.id == feed_id)
            result = await session.execute(stmt)
            feed = result.scalar_one_or_none()

            if not feed:
                logger.error("Feed not found", extra={"feed_id": feed_id})
                return {"status": "error", "message": "Feed not found"}

            if feed.source_type == FeedSourceType.VIRTUAL.value:
                logger.info("Skipping HTTP fetch for virtual feed", extra={"feed_id": feed_id})
                return {"status": "skipped", "feed_id": feed_id, "new_entries": 0}

            logger.info("Fetching feed", extra={"feed_id": feed_id, "url": feed.url})

            # Fetch feed content
            logger.debug("Requesting feed", extra={"url": feed.url})
            fetch_result = await fetch_feed(feed.url, feed.etag, feed.last_modified)

            if fetch_result is None:
                # Not modified (304)
                logger.info("Feed not modified (304)", extra={"feed_id": feed_id, "url": feed.url})
                feed.last_fetched_at = datetime.now(UTC)
                feed.last_success_at = feed.last_fetched_at
                feed.status = FeedStatus.ACTIVE
                feed.error_count = 0
                feed.fetch_error_message = None
                feed.next_fetch_at = datetime.now(UTC) + timedelta(minutes=15)
                return {"status": "not_modified", "new_entries": 0}

            logger.debug("Feed content received, parsing...", extra={"feed_id": feed_id})

            content, cache_headers = fetch_result

            # Parse feed
            logger.debug("Parsing feed content...", extra={"feed_id": feed_id})
            parsed_feed = await parse_feed(content, feed.url)
            logger.info(
                "Parsed feed",
                extra={
                    "feed_id": feed_id,
                    "title": parsed_feed.title,
                    "entries_count": len(parsed_feed.entries),
                },
            )

            # Update feed metadata
            logger.debug(
                "Feed metadata",
                extra={
                    "feed_id": feed_id,
                    "parsed_icon_url": parsed_feed.icon_url,
                    "current_icon_url": feed.icon_url,
                },
            )
            feed.title = parsed_feed.title or feed.title
            feed.description = parsed_feed.description or feed.description
            feed.site_url = parsed_feed.site_url or feed.site_url
            feed.language = parsed_feed.language or feed.language
            feed.icon_url = parsed_feed.icon_url or feed.icon_url
            logger.debug(
                "Updated feed metadata", extra={"feed_id": feed_id, "icon_url": feed.icon_url}
            )
            feed.status = FeedStatus.ACTIVE
            feed.error_count = 0
            feed.fetch_error_message = None
            fetched_at = datetime.now(UTC)
            feed.last_fetched_at = fetched_at
            feed.last_success_at = fetched_at

            # Check vectorization once for the entire batch
            should_embed = await _should_embed_entries(ctx, session)

            # Prefetch existing entries so oldest-first feeds skip already imported items
            # without exhausting MAX_ENTRIES_PER_FETCH before reaching newly appended entries.
            parsed_guids = list(dict.fromkeys(entry.guid for entry in parsed_feed.entries))
            existing_by_guid: dict[str, Entry] = {}
            guid_chunk_size = 500
            for offset in range(0, len(parsed_guids), guid_chunk_size):
                chunk = parsed_guids[offset : offset + guid_chunk_size]
                existing_stmt = select(Entry).where(Entry.feed_id == feed.id, Entry.guid.in_(chunk))
                existing_result = await session.execute(existing_stmt)
                for existing_row in existing_result.scalars():
                    if existing_row.guid is not None:
                        existing_by_guid[existing_row.guid] = existing_row

            # Process entries (bound newly inserted entries per fetch to prevent starvation on oversized feeds)
            new_entries = 0
            fulltext_fetches = 0
            seen_new_guids: set[str] = set()
            truncated_new_entries = False
            latest_entry_time = feed.last_entry_at
            # A previously stored future date would otherwise stay ahead of every later fetch.
            if latest_entry_time is not None and publication_time_was_replaced(
                latest_entry_time,
                effective_published_at(latest_entry_time, fetched_at),
            ):
                latest_entry_time = None
                feed.last_entry_at = None

            for parsed_entry in parsed_feed.entries:
                existing_entry = existing_by_guid.get(parsed_entry.guid)

                if existing_entry:
                    # Keep the original fetch time. Using "now" would pin an old
                    # undated or future-dated article to the top on the next refresh.
                    published_at = effective_published_at(
                        existing_entry.published_at,
                        existing_entry.created_at,
                    )
                    if publication_time_was_replaced(existing_entry.published_at, published_at):
                        logger.debug(
                            "Replaced abnormal publication time with fetch time",
                            extra={
                                "feed_id": feed_id,
                                "guid": parsed_entry.guid,
                                "published_at": published_at.isoformat(),
                            },
                        )
                        existing_entry.published_at = published_at
                    if latest_entry_time is None or published_at > latest_entry_time:
                        latest_entry_time = published_at
                    continue

                if parsed_entry.guid in seen_new_guids:
                    continue

                if new_entries >= MAX_ENTRIES_PER_FETCH:
                    truncated_new_entries = True
                    break

                published_at = effective_published_at(parsed_entry.published_at, fetched_at)
                if publication_time_was_replaced(parsed_entry.published_at, published_at):
                    logger.debug(
                        "Replaced abnormal publication time with fetch time",
                        extra={
                            "feed_id": feed_id,
                            "guid": parsed_entry.guid,
                            "published_at": published_at.isoformat(),
                        },
                    )
                if latest_entry_time is None or published_at > latest_entry_time:
                    latest_entry_time = published_at

                # Determine content: fetch full text if feed only provides summary
                entry_content: str | None = None
                if (
                    not use_firecrawl
                    and not parsed_entry.has_full_content
                    and parsed_entry.url
                    and fulltext_fetches < MAX_FULLTEXT_PER_FETCH
                ):
                    fulltext_fetches += 1
                    logger.info(
                        "Entry has no full content, fetching from URL",
                        extra={"feed_id": feed_id, "url": parsed_entry.url},
                    )
                    try:
                        page = await fetch_page_content(
                            parsed_entry.url,
                            FetchOptions(
                                allow_firecrawl=False,
                                allow_renderer=False,
                                user_agent=ARTICLE_USER_AGENT,
                            ),
                        )
                        extracted_content = page.content if page else None
                        if extracted_content:
                            entry_content = extracted_content
                            logger.info(
                                "Successfully extracted full text",
                                extra={
                                    "feed_id": feed_id,
                                    "content_length": len(extracted_content),
                                },
                            )
                        else:
                            logger.warning(
                                "Full text extraction returned empty, using summary",
                                extra={"feed_id": feed_id},
                            )
                    except Exception as extract_err:
                        logger.warning(
                            "Full text extraction failed, using summary",
                            extra={"feed_id": feed_id, "error": str(extract_err)},
                        )

                if not entry_content and parsed_entry.content:
                    entry_content = await postprocess_html(
                        parsed_entry.content, base_url=parsed_entry.url
                    )

                has_feed_fulltext = bool(
                    parsed_entry.has_full_content
                    and entry_content
                    and parsed_entry.content != parsed_entry.summary
                )
                # Create new entry
                entry = Entry(
                    feed_id=feed.id,
                    guid=parsed_entry.guid,
                    url=parsed_entry.url,
                    title=parsed_entry.title,
                    author=parsed_entry.author,
                    content=entry_content,
                    summary=parsed_entry.summary,
                    fulltext_source="feed" if has_feed_fulltext else None,
                    published_at=published_at,
                )
                try:
                    # Use savepoint so one duplicate insert won't abort the whole feed fetch tx.
                    async with session.begin_nested():
                        session.add(entry)
                        await session.flush()  # Get entry ID
                except IntegrityError as e:
                    if _is_duplicate_feed_guid_error(e):
                        logger.info(
                            "Skipping duplicate entry caused by concurrent fetch",
                            extra={
                                "feed_id": feed_id,
                                "guid": parsed_entry.guid,
                                "url": parsed_entry.url,
                            },
                        )
                        seen_new_guids.add(parsed_entry.guid)
                        continue
                    raise
                seen_new_guids.add(parsed_entry.guid)
                new_entries += 1
                if parsed_entry.url:
                    new_article_ids.append((entry.id, parsed_entry.has_full_content))
                    if use_firecrawl and not has_feed_fulltext:
                        public_article_ids.append(entry.id)

                # M3: Collect entry ID for embedding (enqueued after commit)
                if should_embed:
                    pending_embedding_ids.append(entry.id)

            if new_article_ids:
                rules = Subscription.article_fetch_rules
                subscribers = await session.execute(
                    select(Subscription.id, rules["force_fulltext"].as_boolean()).where(
                        Subscription.feed_id == feed.id, rules.is_not(None)
                    )
                )
                article_subscriptions = [
                    (subscription_id, bool(force)) for subscription_id, force in subscribers
                ]

            # Persist cache validators only when the entire feed batch finished without truncating new entries.
            if truncated_new_entries:
                feed.etag = None
                feed.last_modified = None
                logger.info(
                    "Deferred feed cache validators after hitting per-fetch new-entry cap",
                    extra={
                        "feed_id": feed_id,
                        "new_entries": new_entries,
                        "max_entries_per_fetch": MAX_ENTRIES_PER_FETCH,
                    },
                )
            elif cache_headers:
                if "etag" in cache_headers:
                    feed.etag = cache_headers["etag"]
                if "last-modified" in cache_headers:
                    feed.last_modified = cache_headers["last-modified"]

            # Update last_entry_at and schedule next fetch
            if latest_entry_time:
                feed.last_entry_at = latest_entry_time

            # Schedule next fetch (15 minutes from now)
            feed.next_fetch_at = datetime.now(UTC) + timedelta(minutes=15)

            logger.info(
                "Successfully fetched feed",
                extra={
                    "feed_id": feed_id,
                    "url": feed.url,
                    "new_entries": new_entries,
                    "total_entries": len(parsed_feed.entries),
                },
            )
            fetch_result_dict = {
                "status": "success",
                "feed_id": feed_id,
                "new_entries": new_entries,
                "total_entries": len(parsed_feed.entries),
            }

        except asyncio.CancelledError:
            logger.warning(
                "Feed fetch cancelled (timeout or shutdown), recording error backoff",
                extra={"feed_id": feed_id},
            )
            pending_embedding_ids.clear()
            await session.rollback()
            stmt = select(Feed).where(Feed.id == feed_id)
            result = await session.execute(stmt)
            cancelled_feed = result.scalar_one_or_none()
            if cancelled_feed:
                cancelled_feed.error_count += 1
                cancelled_feed.fetch_error_message = "Feed fetch cancelled or timed out"
                cancelled_feed.last_fetched_at = datetime.now(UTC)
                if cancelled_feed.error_count >= 10:
                    cancelled_feed.status = FeedStatus.ERROR
                retry_minutes = min(60, 15 * (2 ** min(cancelled_feed.error_count - 1, 5)))
                cancelled_feed.next_fetch_at = datetime.now(UTC) + timedelta(minutes=retry_minutes)
                await session.commit()
            raise
        except Exception as e:
            logger.exception(
                "Failed to fetch feed",
                extra={"feed_id": feed_id},
            )
            # Discard partial entries/metadata before recording a durable failure.
            await session.rollback()
            # Update feed error status
            stmt = select(Feed).where(Feed.id == feed_id)
            result = await session.execute(stmt)
            feed = result.scalar_one_or_none()

            if feed:
                feed.error_count += 1
                feed.fetch_error_message = str(e)[:1000]
                feed.last_fetched_at = datetime.now(UTC)

                # Disable feed after 10 consecutive errors
                if feed.error_count >= 10:
                    logger.warning(
                        "Feed disabled after 10 consecutive errors",
                        extra={"feed_id": feed_id, "url": feed.url},
                    )
                    feed.status = FeedStatus.ERROR

                # Schedule retry with exponential backoff
                retry_minutes = min(60, 15 * (2 ** min(feed.error_count - 1, 5)))
                feed.next_fetch_at = datetime.now(UTC) + timedelta(minutes=retry_minutes)

                logger.info(
                    "Scheduling retry with exponential backoff",
                    extra={
                        "feed_id": feed_id,
                        "retry_minutes": retry_minutes,
                        "error_count": feed.error_count,
                    },
                )

            # Don't enqueue embedding tasks on error
            pending_embedding_ids.clear()

            # Commit health records through the context manager. Scheduled fetches
            # respect next_fetch_at; manual retries remain immediately available.
            fetch_result_dict = {"status": "error", "feed_id": feed_id, "message": str(e)}

    if fetch_result_dict["status"] == "success":
        for entry_id in public_article_ids[:MAX_FULLTEXT_PER_FETCH]:
            try:
                await queue_public_article(ctx["redis"], entry_id)
            except Exception:
                logger.warning("Could not queue public article fetch", extra={"entry_id": entry_id})
        for subscription_id, force in article_subscriptions:
            candidates = [
                (entry_id, has_fulltext)
                for entry_id, has_fulltext in new_article_ids
                if force or not has_fulltext
            ]
            for start in range(0, len(candidates), ARTICLE_FETCH_BATCH_SIZE):
                try:
                    await ctx["redis"].enqueue_job(
                        "fetch_subscription_articles",
                        subscription_id,
                        candidates[start : start + ARTICLE_FETCH_BATCH_SIZE],
                    )
                except Exception:
                    logger.warning(
                        "Could not queue subscription article fetch",
                        extra={"subscription_id": subscription_id},
                    )

    # Enqueue embedding tasks AFTER the session has committed so the worker can see the entries
    for entry_id in pending_embedding_ids:
        await ctx["redis"].enqueue_job("generate_entry_embedding", entry_id)
    if pending_embedding_ids:
        logger.debug(
            "Queued embedding tasks after commit",
            extra={"feed_id": feed_id, "count": len(pending_embedding_ids)},
        )

    return fetch_result_dict


async def fetch_all_feeds(ctx: dict[str, Any]) -> dict[str, int]:
    """
    Fetch all active feeds.

    Args:
        ctx: Worker context.

    Returns:
        Dictionary with fetch statistics.
    """
    logger.info("Starting to fetch all active feeds")
    async with get_session_context() as session:
        # Get all active feeds that are due for fetching
        now = datetime.now(UTC)
        stmt = select(Feed).where(
            Feed.source_type == FeedSourceType.RSS.value,
            Feed.status == FeedStatus.ACTIVE,
            (Feed.next_fetch_at.is_(None)) | (Feed.next_fetch_at <= now),
        )
        result = await session.execute(stmt)
        feeds = result.scalars().all()

        logger.info("Found feeds to fetch", extra={"count": len(feeds)})

        # Queue fetch tasks for each feed
        for feed in feeds:
            logger.debug("Queueing feed", extra={"feed_id": feed.id, "url": feed.url})
            await ctx["redis"].enqueue_job(
                "fetch_feed_task",
                feed.id,
                _job_id=feed_job_id(feed.id),
                _expires=FEED_QUEUE_EXPIRY_SECONDS,
            )

        logger.info("Queued feeds for fetching", extra={"count": len(feeds)})
        return {"feeds_queued": len(feeds)}


async def scheduled_fetch(ctx: dict[str, Any]) -> dict[str, int]:
    """
    Scheduled task to fetch all feeds (runs every 15 minutes).

    Args:
        ctx: Worker context.

    Returns:
        Dictionary with fetch statistics.
    """
    logger.info("Running scheduled feed fetch (every 15 minutes)")
    return await fetch_all_feeds(ctx)


# Export task functions (arq uses the exported name)
fetch_feed_task_exported = fetch_feed_task
