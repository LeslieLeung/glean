"""Durable, bounded System One classification independent of vectorization."""

from datetime import UTC, datetime
from typing import Any

import httpx
from arq import Retry
from pydantic import ValidationError
from sqlalchemy import select

from glean_core.schemas.systemone import SystemOneConfig
from glean_core.services import TypedConfigService
from glean_core.services.entry_automation import (
    lock_ad_automation_subscribers,
    mark_ad_read_for_subscribers,
)
from glean_core.services.systemone_providers import get_provider
from glean_core.services.systemone_service import (
    article_text,
    classify_text,
    is_advertisement,
    is_configured,
)
from glean_database.models import (
    Entry,
    Feed,
    SystemConfig,
    classification_opted_out_feed_ids_stmt,
)
from glean_database.session import get_session_context


async def enqueue_jev_classifications(ctx: dict[str, Any]) -> dict[str, int]:
    """Recover pending articles, including old articles and missed feed enqueues."""
    async with get_session_context() as session:
        config = await TypedConfigService(session).get(SystemOneConfig)
        if not config.enabled or not is_configured(config):
            return {"queued": 0}
        opted_out_feed_ids = classification_opted_out_feed_ids_stmt()
        ids = list(
            (
                await session.scalars(
                    select(Entry.id)
                    .where(
                        Entry.classification_status == "pending",
                        Entry.feed_id.not_in(opted_out_feed_ids),
                    )
                    .order_by(Entry.created_at.desc(), Entry.id)
                    .limit(100)
                )
            ).all()
        )
    queued = 0
    for entry_id in ids:
        job = await ctx["redis"].enqueue_job(
            "classify_entry",
            entry_id,
            _job_id=f"jev:{entry_id}",
            _expires=600,
        )
        queued += job is not None
    return {"queued": queued}


async def classify_entry(ctx: dict[str, Any], entry_id: str) -> dict[str, str]:
    async with get_session_context() as session:
        config = await TypedConfigService(session).get(SystemOneConfig)
        entry = await session.get(Entry, entry_id)
        if not config.enabled or not is_configured(config) or not entry:
            return {"status": "disabled"}
        if entry.classification_status != "pending":
            return {"status": entry.classification_status}
        feed = await session.get(Feed, entry.feed_id)
        if feed is not None and not feed.classification_enabled:
            entry.classification_status = "skipped"
            entry.classification_error = None
            return {"status": "skipped"}
        feed_id, created_at = entry.feed_id, entry.created_at
        first_classification = (
            not entry.classification_is_backfill and entry.classification_result is None
        )
        snapshot_title = entry.title
        snapshot_url = entry.url
        snapshot_content = entry.content
        snapshot_summary = entry.summary
        text = article_text(snapshot_content or snapshot_summary or "")
        title, url = snapshot_title, snapshot_url

    provider_name = get_provider(config.provider).descriptor.name
    result = None
    error = None
    retry = False
    try:
        result = await classify_text(config, text, title, url)
        status = "done"
    except (httpx.RequestError, ValueError) as exc:
        if isinstance(exc, httpx.RequestError):
            error = f"Could not connect to {provider_name}"
        elif isinstance(exc, ValidationError):
            error = f"{provider_name} returned an invalid classification result"
        else:
            error = str(exc)[:300]
        retry = ctx.get("job_try", 1) < 3
        status = "pending" if retry else "failed"

    async with get_session_context() as session:
        # Serialize completion with settings changes and entry replacements; discard stale responses.
        row = await session.scalar(
            select(SystemConfig)
            .where(SystemConfig.key == SystemOneConfig.NAMESPACE)
            .with_for_update()
        )
        current = SystemOneConfig.model_validate(row.value) if row else SystemOneConfig()
        if not current.enabled or current.version != config.version:
            return {"status": "stale"}
        raw_result = result.model_dump(mode="json") if result is not None else None
        user_ids = ()
        if current.classify_content and first_classification and is_advertisement(raw_result):
            user_ids = await lock_ad_automation_subscribers(session, feed_id, created_at)
        entry = await session.get(Entry, entry_id, with_for_update=True)
        if not entry:
            return {"status": "missing"}
        feed = await session.get(Feed, entry.feed_id)
        if feed is not None and not feed.classification_enabled:
            entry.classification_status = "skipped"
            entry.classification_error = None
            return {"status": "skipped"}
        if (
            entry.classification_status != "pending"
            or entry.title != snapshot_title
            or entry.url != snapshot_url
            or entry.content != snapshot_content
            or entry.summary != snapshot_summary
        ):
            return {"status": "stale"}
        if raw_result is not None:
            if (
                user_ids
                and not entry.classification_is_backfill
                and entry.classification_result is None
            ):
                await mark_ad_read_for_subscribers(session, entry, user_ids)
            entry.classification_result = raw_result
        entry.classification_status = status
        entry.classification_error = error
        entry.classified_at = datetime.now(UTC)
    if retry:
        raise Retry(defer=60 * ctx.get("job_try", 1))
    return {"status": status}
