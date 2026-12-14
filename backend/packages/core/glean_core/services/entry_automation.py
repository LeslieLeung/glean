"""Built-in rules that act on articles for individual subscriptions."""

from collections.abc import Sequence
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from glean_database.models import Entry, Subscription, User, UserEntry

from .entry_dedup import url_user_entry_id


async def lock_ad_automation_subscribers(
    session: AsyncSession, feed_id: str, created_at: datetime
) -> Sequence[str]:
    """Lock eligible subscribers before the worker locks the article itself."""
    eligible = (
        Subscription.feed_id == feed_id,
        Subscription.auto_read_ads_since <= created_at,
    )
    # Lock users before subscriptions, in the same order as unsubscribe and manual state writes.
    user_ids = list(
        await session.scalars(
            select(User.id)
            .where(User.id.in_(select(Subscription.user_id).where(*eligible)))
            .order_by(User.id)
            .with_for_update(key_share=True)
        )
    )
    if not user_ids:
        return ()

    # Recheck subscriptions after waiting for concurrent edits or an unsubscribe.
    return (
        await session.scalars(
            select(Subscription.user_id)
            .where(*eligible, Subscription.user_id.in_(user_ids))
            .order_by(Subscription.id)
            .with_for_update()
        )
    ).all()


async def mark_ad_read_for_subscribers(
    session: AsyncSession, entry: Entry, user_ids: Sequence[str]
) -> None:
    """Apply the ad rule using the same URL identity as manual reading actions."""
    now = datetime.now(UTC)
    for user_id in user_ids:
        state_id = url_user_entry_id(user_id, entry.url, entry.id)
        state = await session.scalar(select(UserEntry).where(UserEntry.id == state_id))
        if state is None:
            session.add(UserEntry(user_id=user_id, entry_id=entry.id, is_read=True, read_at=now))
        # Legacy web mark-unread operations retain read_at.
        elif not state.is_read and not state.manual_unread and state.read_at is None:
            state.is_read = True
            state.read_at = now
