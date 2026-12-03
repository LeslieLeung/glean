"""
MCP tools for subscription operations.

Provides listing functionality for RSS and virtual feed subscriptions.
"""

from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.fastmcp import Context
from mcp.server.session import ServerSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from glean_core import get_logger
from glean_core.services.entry_dedup import count_distinct_articles, url_user_entry_id
from glean_database.models import (
    APITokenScope,
    Entry,
    Feed,
    FeedSourceType,
    Subscription,
    UserEntry,
)
from glean_database.session import get_session_context

from ..auth import extract_scoped_feed_ids, extract_user_id_from_scopes, has_mcp_scope
from ..server import MCPContext

logger = get_logger(__name__)


async def list_subscriptions(
    ctx: Context[ServerSession, MCPContext],
    folder_id: str | None = None,
) -> list[dict[str, str | int | None]]:
    """
    List feed subscriptions (including virtual feeds).

    Tokens with `mcp:read` see all subscriptions. Tokens with only `feeds:ingest`
    see only the virtual feeds they are authorized to push into.

    Args:
        ctx: MCP context.
        folder_id: Optional folder ID to filter subscriptions.
                   Pass empty string to get ungrouped subscriptions only.

    Returns:
        List of subscriptions with id, feed_id, feed_title, feed_url, source_type, unread_count.
    """
    access_token = get_access_token()
    if not access_token:
        return [{"error": "Authentication required"}]

    user_id = extract_user_id_from_scopes(access_token.scopes)
    if not user_id:
        return [{"error": "Invalid authentication token"}]

    can_read_all = has_mcp_scope(access_token.scopes, APITokenScope.MCP_READ)
    can_ingest = has_mcp_scope(access_token.scopes, APITokenScope.FEEDS_INGEST)
    if not can_read_all and not can_ingest:
        return [{"error": "API token lacks required scope: mcp:read or feeds:ingest"}]

    async with get_session_context() as session:
        stmt = (
            select(Subscription)
            .join(Subscription.feed)
            .where(Subscription.user_id == user_id)
            .options(selectinload(Subscription.feed))
            .order_by(Subscription.created_at.desc())
        )

        if not can_read_all:
            stmt = stmt.where(
                Feed.source_type == FeedSourceType.VIRTUAL.value,
                Feed.owner_user_id == user_id,
            )
            allowed_feed_ids = extract_scoped_feed_ids(access_token.scopes)
            if allowed_feed_ids is not None:
                if not allowed_feed_ids:
                    return []
                stmt = stmt.where(Subscription.feed_id.in_(allowed_feed_ids))

        if folder_id == "":
            stmt = stmt.where(Subscription.folder_id.is_(None))
        elif folder_id is not None:
            stmt = stmt.where(Subscription.folder_id == folder_id)

        result = await session.execute(stmt)
        subscriptions = result.scalars().all()
        if not subscriptions:
            return []

        feed_ids = [sub.feed_id for sub in subscriptions]
        unread_counts_stmt = (
            select(
                Entry.feed_id,
                count_distinct_articles().label("unread_count"),
            )
            .where(Entry.feed_id.in_(feed_ids))
            .outerjoin(
                UserEntry,
                UserEntry.id == url_user_entry_id(user_id),
            )
            .where((UserEntry.is_read.is_(False)) | (UserEntry.is_read.is_(None)))
            .group_by(Entry.feed_id)
        )
        unread_result = await session.execute(unread_counts_stmt)
        unread_counts_by_feed = {row[0]: row[1] for row in unread_result.all()}

        responses: list[dict[str, str | int | None]] = []
        for sub in subscriptions:
            unread_count = unread_counts_by_feed.get(sub.feed_id, 0)
            responses.append(
                {
                    "id": str(sub.id),
                    "feed_id": str(sub.feed_id),
                    "feed_title": sub.custom_title or sub.feed.title if sub.feed else None,
                    "feed_url": sub.feed.url if sub.feed else None,
                    "source_type": sub.feed.source_type if sub.feed else FeedSourceType.RSS.value,
                    "unread_count": unread_count,
                    "folder_id": str(sub.folder_id) if sub.folder_id else None,
                }
            )

        logger.info(
            "MCP list_subscriptions completed",
            extra={
                "user_id": user_id,
                "subscription_count": len(responses),
            },
        )

        return responses
