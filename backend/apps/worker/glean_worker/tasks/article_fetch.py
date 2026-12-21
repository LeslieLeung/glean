"""Complete public articles and fetch private versions for subscriptions."""

import asyncio
import os
from typing import Any

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from glean_core import get_logger
from glean_database.models import Entry, Feed, Subscription, SubscriptionEntryContent
from glean_database.session import get_session_context
from glean_rss import FetchOptions, fetch_and_extract_fulltext, fetch_page_content
from glean_rss.article_request import ARTICLE_USER_AGENT
from glean_rss.firecrawl import improves_article

logger = get_logger(__name__)

# At most 5 x (17s headless + 30s HTTP), below the worker's job timeout.
ARTICLE_FETCH_BATCH_SIZE = 5


async def fetch_public_article(ctx: dict[str, Any], entry_id: str) -> None:
    """Complete a shared article using only the public URL and feed language."""
    service_url = os.getenv("GLEAN_FIRECRAWL_URL")
    if not service_url:
        return
    async with get_session_context() as session:
        row = (
            await session.execute(
                select(Entry.url, Feed.language)
                .join(Feed, Entry.feed_id == Feed.id)
                .where(Entry.id == entry_id, Entry.fulltext_source.is_(None))
            )
        ).one_or_none()
    if row is None or not row.url:
        return

    page = await fetch_page_content(
        row.url,
        FetchOptions(
            firecrawl_url=service_url,
            firecrawl_token=os.getenv("GLEAN_FIRECRAWL_TOKEN"),
            renderer_url=os.getenv("GLEAN_ARTICLE_RENDERER_URL"),
            language=row.language,
            user_agent=ARTICLE_USER_AGENT,
        ),
    )
    if page is None or not page.content:
        return
    candidate = page.content

    regenerate_embedding = False
    async with get_session_context() as session:
        entry = await session.get(Entry, entry_id, with_for_update=True)
        if entry is None or entry.url != row.url or entry.fulltext_source is not None:
            return
        feed = await session.get(Feed, entry.feed_id)
        embedding_enabled = feed.embedding_enabled if feed is not None else True
        if await asyncio.to_thread(improves_article, candidate, entry.content or entry.summary):
            entry.content = candidate
            if embedding_enabled:
                regenerate_embedding = entry.embedding_status != "pending"
                entry.embedding_status = "pending"
            else:
                entry.embedding_status = "skipped"
            entry.embedding_error = None
            entry.embedding_at = None
            entry.word_count = None
        if page.source in {"firecrawl", "x_oembed"}:
            entry.fulltext_source = page.source

    if regenerate_embedding and (redis := ctx.get("redis")) is not None:
        try:
            await redis.enqueue_job("generate_entry_embedding", entry_id)
        except Exception:
            # The embedding maintenance job also picks up entries left pending.
            logger.warning("Could not queue article re-embedding", extra={"entry_id": entry_id})


async def fetch_subscription_articles(
    _ctx: dict[str, Any], subscription_id: str, candidates: list[tuple[str, bool]]
) -> None:
    async with get_session_context() as session:
        subscription = await session.get(Subscription, subscription_id)
        if subscription is None or not subscription.article_fetch_rules:
            return
        rules = subscription.article_fetch_rules
        if not any(
            rules.get(option)
            for option in ("force_fulltext", "css_selector", "headless", "headers", "cookie")
        ):
            return

        entry_ids = [
            entry_id
            for entry_id, has_fulltext in candidates[:ARTICLE_FETCH_BATCH_SIZE]
            if rules.get("force_fulltext") or not has_fulltext
        ]
        if not entry_ids:
            return

        already_fetched = select(SubscriptionEntryContent.entry_id).where(
            SubscriptionEntryContent.subscription_id == subscription_id
        )
        entries = (
            await session.execute(
                select(Entry.id, Entry.url).where(
                    Entry.id.in_(entry_ids),
                    Entry.feed_id == subscription.feed_id,
                    Entry.id.not_in(already_fetched),
                )
            )
        ).all()

    renderer_url = os.environ.get("GLEAN_ARTICLE_RENDERER_URL") if rules.get("headless") else None
    if rules.get("headless") and not renderer_url:
        logger.warning(
            "Article renderer unavailable; using HTTP", extra={"subscription_id": subscription_id}
        )

    results: dict[str, str] = {}
    for entry_id, url in entries:
        content = await fetch_and_extract_fulltext(
            url,
            selector=rules.get("css_selector"),
            request_origin=rules.get("request_origin"),
            headers=rules.get("headers"),
            cookie=rules.get("cookie"),
            renderer_url=renderer_url,
        )
        if content:
            results[entry_id] = content

    if not results:
        return

    async with get_session_context() as session:
        current = await session.get(Subscription, subscription_id, with_for_update=True)
        if current is None or current.article_fetch_rules != rules:
            return

        existing_ids = await session.scalars(
            select(Entry.id).where(Entry.id.in_(results), Entry.feed_id == current.feed_id)
        )
        values = [
            {"subscription_id": subscription_id, "entry_id": entry_id, "content": results[entry_id]}
            for entry_id in existing_ids
        ]
        if values:
            await session.execute(
                insert(SubscriptionEntryContent).values(values).on_conflict_do_nothing()
            )
