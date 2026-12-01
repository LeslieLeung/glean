"""Fetch private versions of new articles for a subscription."""

import os
from typing import Any

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from glean_core import get_logger
from glean_database.models import Entry, Subscription, SubscriptionEntryContent
from glean_database.session import get_session_context
from glean_rss import fetch_and_extract_fulltext

logger = get_logger(__name__)

# At most 5 x (17s headless + 30s HTTP), below the worker's job timeout.
ARTICLE_FETCH_BATCH_SIZE = 5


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
