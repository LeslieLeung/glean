"""Resolve article content in the context of the current subscriber."""

from typing import cast

from sqlalchemy import func, select
from sqlalchemy.sql.elements import ColumnElement

from glean_database.models import Entry, Subscription, SubscriptionEntryContent


def article_content_for(user_id: str) -> ColumnElement[str | None]:
    private_content = (
        select(SubscriptionEntryContent.content)
        .join(Subscription, Subscription.id == SubscriptionEntryContent.subscription_id)
        .where(
            SubscriptionEntryContent.entry_id == Entry.id,
            Subscription.feed_id == Entry.feed_id,
            Subscription.user_id == user_id,
        )
        .correlate(Entry)
        .scalar_subquery()
    )
    return cast(
        ColumnElement[str | None],
        func.coalesce(private_content, Entry.content).label("article_content"),
    )
