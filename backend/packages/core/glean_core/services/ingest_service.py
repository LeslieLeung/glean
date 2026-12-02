"""Service for ingesting externally pushed entries into virtual feeds."""

from __future__ import annotations

from datetime import UTC, datetime
from html import escape
from typing import Any

from arq.connections import ArqRedis
from bs4 import BeautifulSoup
from markdown_it import MarkdownIt
from sqlalchemy import delete, desc, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from glean_core import get_logger
from glean_core.article_jobs import queue_public_article
from glean_core.published_at import effective_published_at
from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus
from glean_core.schemas.feed import VirtualFeedIngestConfig
from glean_core.schemas.ingest import (
    ContentFormat,
    IngestBatchResponse,
    IngestEntryRequest,
    IngestEntryResponse,
)
from glean_database.models import Entry, Feed, FeedSourceType, FeedStatus, VectorCleanupPending
from glean_database.models.base import generate_uuid
from glean_rss import postprocess_html, sanitize_html

from .typed_config_service import TypedConfigService

logger = get_logger(__name__)

_MARKDOWN_RENDERER = (
    MarkdownIt("commonmark", {"html": False, "breaks": True})
    .enable("table")
    .enable("strikethrough")
)
_AUTO_SUMMARY_MAX_CHARS = 300


def _is_duplicate_feed_guid_error(error: IntegrityError) -> bool:
    return "uq_feed_guid" in str(getattr(error, "orig", error))


def _render_plain_text_to_html(text: str) -> str:
    paragraphs = [part.strip() for part in text.replace("\r\n", "\n").split("\n\n") if part.strip()]
    if not paragraphs:
        return ""
    rendered = [f"<p>{escape(paragraph).replace(chr(10), '<br>')}</p>" for paragraph in paragraphs]
    return "\n".join(rendered)


async def render_ingest_content(
    content: str | None,
    content_format: ContentFormat,
    base_url: str | None = None,
) -> str | None:
    """Convert raw ingested content to sanitized HTML."""
    if content is None:
        return None
    if not content.strip():
        return ""

    if content_format == "markdown":
        rendered = _MARKDOWN_RENDERER.render(content)
        return sanitize_html(rendered) or ""
    if content_format == "text":
        return sanitize_html(_render_plain_text_to_html(content)) or ""

    # Default: HTML
    if base_url:
        return await postprocess_html(content, base_url=base_url)
    return sanitize_html(content) or ""


def _build_summary(summary: str | None, rendered_html: str | None) -> str | None:
    if summary is not None:
        cleaned = sanitize_html(summary)
        if cleaned is not None:
            text = BeautifulSoup(cleaned, "html.parser").get_text(" ", strip=True)
            return text[:4000] if text else None
        return None
    if not rendered_html:
        return None
    text = BeautifulSoup(rendered_html, "html.parser").get_text(" ", strip=True)
    if not text:
        return None
    if len(text) <= _AUTO_SUMMARY_MAX_CHARS:
        return text
    return f"{text[: _AUTO_SUMMARY_MAX_CHARS - 1].rstrip()}…"


def _parse_ingest_config(raw: dict[str, Any] | None) -> VirtualFeedIngestConfig:
    if not raw:
        return VirtualFeedIngestConfig()
    return VirtualFeedIngestConfig.model_validate(raw)


class FeedIngestService:
    """Ingest external entries into creator-private virtual feeds."""

    def __init__(self, session: AsyncSession, redis: ArqRedis | None = None):
        self.session = session
        self.redis = redis

    async def _get_owned_virtual_feed(self, feed_id: str, owner_user_id: str) -> Feed:
        feed = await self.session.scalar(
            select(Feed).where(
                Feed.id == feed_id,
                Feed.source_type == FeedSourceType.VIRTUAL.value,
                Feed.owner_user_id == owner_user_id,
            )
        )
        if feed is None:
            raise LookupError("Virtual feed not found")
        return feed

    async def _is_embedding_globally_enabled(self) -> bool:
        config = await TypedConfigService(self.session).get(EmbeddingConfig)
        return config.enabled and config.status in (
            VectorizationStatus.IDLE,
            VectorizationStatus.REBUILDING,
        )

    async def _stage_vector_cleanup(self, feed_id: str, entry_ids: list[str]) -> None:
        """Idempotently stage durable vector deletion rows for removed or skipped entries."""
        if not entry_ids:
            return
        values = [
            {"entry_id": entry_id, "feed_id": feed_id} for entry_id in dict.fromkeys(entry_ids)
        ]
        await self.session.execute(
            pg_insert(VectorCleanupPending)
            .values(values)
            .on_conflict_do_nothing(index_elements=[VectorCleanupPending.entry_id])
        )

    async def _enforce_retention(self, feed: Feed, max_entries: int | None) -> list[str]:
        if max_entries is None:
            return []
        excess_ids = list(
            (
                await self.session.scalars(
                    select(Entry.id)
                    .where(Entry.feed_id == feed.id)
                    .order_by(desc(Entry.published_at), desc(Entry.created_at), desc(Entry.id))
                    .offset(max_entries)
                )
            ).all()
        )
        if not excess_ids:
            return []

        excess_entries = (
            await self.session.scalars(select(Entry).where(Entry.id.in_(excess_ids)))
        ).all()
        await self._stage_vector_cleanup(feed.id, excess_ids)
        for entry in excess_entries:
            await self.session.delete(entry)
        return excess_ids

    async def _enqueue_post_commit_jobs(
        self,
        *,
        feed_id: str,
        embedding_entry_ids: list[str],
        fulltext_entry_ids: list[str],
        deleted_entry_ids: list[str],
    ) -> None:
        if self.redis is None:
            return
        for entry_id in embedding_entry_ids:
            try:
                await self.redis.enqueue_job("generate_entry_embedding", entry_id)
            except Exception:
                logger.warning(
                    "Could not enqueue embedding job for ingested entry",
                    extra={"feed_id": feed_id, "entry_id": entry_id},
                )
        for entry_id in fulltext_entry_ids:
            try:
                await queue_public_article(self.redis, entry_id)
            except Exception:
                logger.warning(
                    "Could not enqueue public fulltext job for ingested entry",
                    extra={"feed_id": feed_id, "entry_id": entry_id},
                )
        if deleted_entry_ids:
            try:
                await self.redis.enqueue_job(
                    "cleanup_orphan_embeddings",
                    feed_id,
                    deleted_entry_ids,
                )
            except Exception:
                logger.warning(
                    "Could not enqueue vector cleanup for pruned virtual feed entries",
                    extra={"feed_id": feed_id, "count": len(deleted_entry_ids)},
                )

    async def _apply_existing_entry_in_tx(
        self,
        *,
        feed: Feed,
        cfg: VirtualFeedIngestConfig,
        existing: Entry,
        payload: IngestEntryRequest,
        guid: str,
        url: str,
        author: str | None,
        rendered_content: str | None,
        summary: str | None,
        published_at: datetime,
        now: datetime,
        should_embed_globally: bool,
    ) -> tuple[IngestEntryResponse, bool, bool, bool]:
        """Return duplicate or apply an upsert to an existing (feed_id, guid) entry."""
        if not payload.upsert:
            return (
                IngestEntryResponse(
                    entry_id=existing.id,
                    feed_id=feed.id,
                    guid=existing.guid or guid,
                    status="duplicate",
                    title=existing.title,
                    url=existing.url,
                    published_at=existing.published_at or existing.created_at,
                ),
                False,
                False,
                False,
            )

        had_prior_embedding = (
            existing.embedding_status != "skipped" or existing.embedding_at is not None
        )
        needs_vector_cleanup = bool(not cfg.enable_embedding and had_prior_embedding)
        if needs_vector_cleanup:
            await self._stage_vector_cleanup(feed.id, [existing.id])
        elif cfg.enable_embedding:
            await self.session.execute(
                delete(VectorCleanupPending).where(VectorCleanupPending.entry_id == existing.id)
            )

        existing.title = payload.title
        existing.url = url
        existing.author = author
        existing.content = rendered_content
        existing.summary = summary
        existing.fulltext_source = "ingest" if rendered_content else None
        existing.published_at = published_at
        existing.embedding_status = "pending" if cfg.enable_embedding else "skipped"
        existing.embedding_error = None
        existing.embedding_at = None
        existing.word_count = None
        existing.classification_status = "skipped" if cfg.skip_classification else "pending"
        existing.classification_error = None
        existing.classification_result = None
        existing.classified_at = None

        if feed.last_entry_at is None or published_at > feed.last_entry_at:
            feed.last_entry_at = published_at
        feed.last_success_at = now
        feed.last_fetched_at = now
        feed.status = FeedStatus.ACTIVE
        feed.error_count = 0
        feed.fetch_error_message = None

        needs_fulltext = bool(
            url
            and not rendered_content
            and (
                payload.fetch_fulltext is True
                or (payload.fetch_fulltext is None and cfg.auto_fetch_fulltext)
            )
        )
        return (
            IngestEntryResponse(
                entry_id=existing.id,
                feed_id=feed.id,
                guid=existing.guid or guid,
                status="updated",
                title=existing.title,
                url=existing.url,
                published_at=published_at,
            ),
            bool(cfg.enable_embedding and should_embed_globally),
            needs_fulltext,
            needs_vector_cleanup,
        )

    async def _upsert_one_in_tx(
        self,
        feed: Feed,
        cfg: VirtualFeedIngestConfig,
        payload: IngestEntryRequest,
        *,
        now: datetime,
        should_embed_globally: bool,
        idempotency_key: str | None = None,
    ) -> tuple[IngestEntryResponse, bool, bool, bool]:
        """Insert or upsert a single entry within an active transaction.

        Returns (response, needs_embedding, needs_fulltext, needs_vector_cleanup).
        """
        guid = (
            payload.external_id
            or (
                idempotency_key.strip()[:500]
                if idempotency_key and idempotency_key.strip()
                else None
            )
            or generate_uuid()
        )
        url = payload.url or ""
        published_at = effective_published_at(payload.published_at, now)
        rendered_content = await render_ingest_content(
            payload.content, payload.content_format, base_url=url or None
        )
        summary = _build_summary(payload.summary, rendered_content)
        author = (
            payload.author.strip()
            if payload.author and payload.author.strip()
            else cfg.default_author
        )

        existing_stmt = select(Entry).where(Entry.feed_id == feed.id, Entry.guid == guid)
        if payload.upsert:
            existing_stmt = existing_stmt.with_for_update()
        existing = await self.session.scalar(existing_stmt)
        if existing is not None:
            return await self._apply_existing_entry_in_tx(
                feed=feed,
                cfg=cfg,
                existing=existing,
                payload=payload,
                guid=guid,
                url=url,
                author=author,
                rendered_content=rendered_content,
                summary=summary,
                published_at=published_at,
                now=now,
                should_embed_globally=should_embed_globally,
            )

        entry = Entry(
            feed_id=feed.id,
            guid=guid,
            url=url,
            title=payload.title,
            author=author,
            content=rendered_content,
            summary=summary,
            fulltext_source="ingest" if rendered_content else None,
            published_at=published_at,
            embedding_status="pending" if cfg.enable_embedding else "skipped",
            classification_status="skipped" if cfg.skip_classification else "pending",
        )
        try:
            async with self.session.begin_nested():
                self.session.add(entry)
                await self.session.flush()
        except IntegrityError as exc:
            if _is_duplicate_feed_guid_error(exc):
                concurrent_stmt = select(Entry).where(Entry.feed_id == feed.id, Entry.guid == guid)
                if payload.upsert:
                    concurrent_stmt = concurrent_stmt.with_for_update()
                concurrent = await self.session.scalar(concurrent_stmt)
                if concurrent is not None:
                    return await self._apply_existing_entry_in_tx(
                        feed=feed,
                        cfg=cfg,
                        existing=concurrent,
                        payload=payload,
                        guid=guid,
                        url=url,
                        author=author,
                        rendered_content=rendered_content,
                        summary=summary,
                        published_at=published_at,
                        now=now,
                        should_embed_globally=should_embed_globally,
                    )
            raise

        if feed.last_entry_at is None or published_at > feed.last_entry_at:
            feed.last_entry_at = published_at
        feed.last_success_at = now
        feed.last_fetched_at = now
        feed.status = FeedStatus.ACTIVE
        feed.error_count = 0
        feed.fetch_error_message = None

        needs_fulltext = bool(
            url
            and not rendered_content
            and (
                payload.fetch_fulltext is True
                or (payload.fetch_fulltext is None and cfg.auto_fetch_fulltext)
            )
        )
        return (
            IngestEntryResponse(
                entry_id=entry.id,
                feed_id=feed.id,
                guid=guid,
                status="created",
                title=entry.title,
                url=entry.url,
                published_at=published_at,
            ),
            bool(cfg.enable_embedding and should_embed_globally),
            needs_fulltext,
            False,
        )

    async def ingest_entry(
        self,
        feed_id: str,
        owner_user_id: str,
        payload: IngestEntryRequest,
        *,
        idempotency_key: str | None = None,
    ) -> IngestEntryResponse:
        """Ingest a single entry into an owned virtual feed."""
        feed = await self._get_owned_virtual_feed(feed_id, owner_user_id)
        cfg = _parse_ingest_config(feed.ingest_config)
        now = datetime.now(UTC)
        should_embed = await self._is_embedding_globally_enabled()

        (
            response,
            needs_embedding,
            needs_fulltext,
            needs_vector_cleanup,
        ) = await self._upsert_one_in_tx(
            feed,
            cfg,
            payload,
            now=now,
            should_embed_globally=should_embed,
            idempotency_key=idempotency_key,
        )
        pruned_ids = (
            await self._enforce_retention(feed, cfg.retention_max_entries)
            if response.status == "created"
            else []
        )
        await self.session.commit()

        raw_cleanup_ids: list[str] = list(pruned_ids)
        if needs_vector_cleanup:
            raw_cleanup_ids.append(response.entry_id)
        cleanup_ids = list(dict.fromkeys(raw_cleanup_ids))
        await self._enqueue_post_commit_jobs(
            feed_id=feed.id,
            embedding_entry_ids=[response.entry_id] if needs_embedding else [],
            fulltext_entry_ids=[response.entry_id] if needs_fulltext else [],
            deleted_entry_ids=cleanup_ids,
        )
        return response

    async def ingest_batch(
        self,
        feed_id: str,
        owner_user_id: str,
        entries: list[IngestEntryRequest],
    ) -> IngestBatchResponse:
        """Ingest a batch of entries into an owned virtual feed."""
        feed = await self._get_owned_virtual_feed(feed_id, owner_user_id)
        cfg = _parse_ingest_config(feed.ingest_config)
        now = datetime.now(UTC)
        should_embed = await self._is_embedding_globally_enabled()

        items: list[IngestEntryResponse] = []
        embedding_ids: list[str] = []
        fulltext_ids: list[str] = []
        skipped_cleanup_ids: list[str] = []
        created = 0
        updated = 0
        duplicates = 0

        for payload in entries:
            (
                item,
                needs_embedding,
                needs_fulltext,
                needs_vector_cleanup,
            ) = await self._upsert_one_in_tx(
                feed,
                cfg,
                payload,
                now=now,
                should_embed_globally=should_embed,
            )
            items.append(item)
            if item.status == "created":
                created += 1
            elif item.status == "updated":
                updated += 1
            else:
                duplicates += 1
            if needs_embedding:
                embedding_ids.append(item.entry_id)
            if needs_fulltext:
                fulltext_ids.append(item.entry_id)
            if needs_vector_cleanup:
                skipped_cleanup_ids.append(item.entry_id)

        pruned_ids = (
            await self._enforce_retention(feed, cfg.retention_max_entries) if created > 0 else []
        )
        await self.session.commit()

        cleanup_ids = list(dict.fromkeys([*pruned_ids, *skipped_cleanup_ids]))
        await self._enqueue_post_commit_jobs(
            feed_id=feed.id,
            embedding_entry_ids=embedding_ids,
            fulltext_entry_ids=fulltext_ids,
            deleted_entry_ids=cleanup_ids,
        )
        return IngestBatchResponse(
            feed_id=feed.id,
            created=created,
            updated=updated,
            duplicates=duplicates,
            items=items,
        )

    async def delete_entry(self, feed_id: str, owner_user_id: str, entry_id: str) -> None:
        """Delete a single entry from an owned virtual feed."""
        feed = await self._get_owned_virtual_feed(feed_id, owner_user_id)
        entry = await self.session.scalar(
            select(Entry).where(Entry.id == entry_id, Entry.feed_id == feed.id)
        )
        if entry is None:
            raise LookupError("Entry not found")

        await self._stage_vector_cleanup(feed.id, [entry.id])
        await self.session.delete(entry)
        await self.session.commit()

        await self._enqueue_post_commit_jobs(
            feed_id=feed.id,
            embedding_entry_ids=[],
            fulltext_entry_ids=[],
            deleted_entry_ids=[entry_id],
        )
