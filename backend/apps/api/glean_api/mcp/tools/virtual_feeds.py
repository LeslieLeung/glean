"""
MCP tools for virtual feeds and external entry ingestion.

Allows authorized LLM agents to create virtual feeds and push entries directly into Glean.
"""

from datetime import datetime
from typing import Any

from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.fastmcp import Context
from mcp.server.session import ServerSession
from pydantic import ValidationError

from glean_core import get_logger
from glean_core.schemas import (
    ContentFormat,
    CreateVirtualFeedRequest,
    IngestEntryRequest,
    VirtualFeedIngestConfig,
)
from glean_core.services import FeedIngestService, FeedService
from glean_database.models import APITokenScope
from glean_database.session import get_session_context

from ..auth import (
    can_ingest_feed_in_mcp,
    extract_scoped_feed_ids,
    extract_user_id_from_scopes,
    has_mcp_scope,
)
from ..server import MCPContext

logger = get_logger(__name__)


def _get_redis_from_ctx(ctx: Context[ServerSession, MCPContext] | None) -> Any:
    if ctx is None:
        return None
    lifespan_ctx = getattr(ctx.request_context, "lifespan_context", None)
    redis_getter = getattr(lifespan_ctx, "redis_getter", None)
    return redis_getter() if callable(redis_getter) else None


async def push_to_virtual_feed(
    ctx: Context[ServerSession, MCPContext],
    title: str,
    content: str | None = None,
    content_format: ContentFormat = "html",
    feed_id: str | None = None,
    summary: str | None = None,
    url: str | None = None,
    author: str | None = None,
    external_id: str | None = None,
    published_at: str | None = None,
    fetch_fulltext: bool | None = None,
    upsert: bool = False,
) -> dict[str, str | None]:
    """
    Push an entry into one of your virtual feeds.

    Requires the `feeds:ingest` API token scope. If `feed_id` is omitted, the token
    must be scoped to exactly one virtual feed.

    Args:
        ctx: MCP context.
        title: Entry title.
        content: Entry body content.
        content_format: Format of `content`: "html" (default), "markdown", or "text".
        feed_id: Target virtual feed ID (optional when token is scoped to a single feed).
        summary: Optional short summary; auto-generated from content if omitted.
        url: Optional external http(s) URL associated with the entry.
        author: Optional author display name.
        external_id: Optional idempotency key (maps to entry GUID).
        published_at: Optional ISO-8601 publication timestamp.
        fetch_fulltext: Optional flag to fetch full text from `url` when `content` is empty.
        upsert: When true, update the existing entry if `external_id` already exists.

    Returns:
        Ingestion result with entry_id, feed_id, guid, status, title, url, published_at.
    """
    access_token = get_access_token()
    if not access_token:
        return {"error": "Authentication required"}

    user_id = extract_user_id_from_scopes(access_token.scopes)
    if not user_id:
        return {"error": "Invalid authentication token"}

    if not has_mcp_scope(access_token.scopes, APITokenScope.FEEDS_INGEST):
        return {"error": "API token lacks required scope: feeds:ingest"}

    resolved_feed_id = feed_id
    if not resolved_feed_id:
        scoped_ids = extract_scoped_feed_ids(access_token.scopes)
        if scoped_ids is not None and len(scoped_ids) == 1:
            resolved_feed_id = scoped_ids[0]
        else:
            return {
                "error": (
                    "feed_id is required unless the API token is scoped to exactly one virtual feed"
                )
            }

    if not can_ingest_feed_in_mcp(access_token.scopes, resolved_feed_id):
        return {"error": "API token is not authorized to ingest into this feed"}

    parsed_published_at: datetime | None = None
    if published_at:
        try:
            parsed_published_at = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
        except ValueError:
            return {"error": "Invalid published_at timestamp; expected ISO-8601 format"}

    try:
        payload = IngestEntryRequest(
            title=title,
            content=content,
            content_format=content_format,
            summary=summary,
            url=url,
            author=author,
            external_id=external_id,
            published_at=parsed_published_at,
            fetch_fulltext=fetch_fulltext,
            upsert=upsert,
        )
    except ValidationError as exc:
        return {"error": f"Invalid entry payload: {exc.errors()[0]['msg']}"}

    redis = _get_redis_from_ctx(ctx)
    async with get_session_context() as session:
        service = FeedIngestService(session, redis)
        try:
            result = await service.ingest_entry(resolved_feed_id, user_id, payload)
        except LookupError as exc:
            return {"error": str(exc)}

    logger.info(
        "MCP push_to_virtual_feed completed",
        extra={
            "user_id": user_id,
            "feed_id": result.feed_id,
            "entry_id": result.entry_id,
            "status": result.status,
        },
    )
    return {
        "entry_id": result.entry_id,
        "feed_id": result.feed_id,
        "guid": result.guid,
        "status": result.status,
        "title": result.title,
        "url": result.url,
        "published_at": result.published_at.isoformat(),
    }


async def create_virtual_feed(
    ctx: Context[ServerSession, MCPContext],
    title: str,
    description: str | None = None,
    folder_id: str | None = None,
    default_author: str | None = None,
    enable_embedding: bool = True,
    skip_classification: bool = True,
) -> dict[str, str | None]:
    """
    Create a new creator-private virtual feed for external content ingestion.

    Requires the `feeds:manage` API token scope.

    Args:
        ctx: MCP context.
        title: Display title of the virtual feed.
        description: Optional feed description.
        folder_id: Optional feed folder ID.
        default_author: Optional default author for ingested entries.
        enable_embedding: Whether ingested entries should be vectorized for Smart Feed.
        skip_classification: Whether to skip AI-content classification on ingested entries.

    Returns:
        Created virtual feed subscription metadata including feed_id and subscription_id.
    """
    access_token = get_access_token()
    if not access_token:
        return {"error": "Authentication required"}

    user_id = extract_user_id_from_scopes(access_token.scopes)
    if not user_id:
        return {"error": "Invalid authentication token"}

    if not has_mcp_scope(access_token.scopes, APITokenScope.FEEDS_MANAGE):
        return {"error": "API token lacks required scope: feeds:manage"}

    try:
        request = CreateVirtualFeedRequest(
            title=title,
            description=description,
            folder_id=folder_id,
            ingest_config=VirtualFeedIngestConfig(
                default_author=default_author,
                enable_embedding=enable_embedding,
                skip_classification=skip_classification,
            ),
        )
    except ValidationError as exc:
        return {"error": f"Invalid virtual feed parameters: {exc.errors()[0]['msg']}"}

    async with get_session_context() as session:
        service = FeedService(session)
        try:
            sub = await service.create_virtual_feed(user_id, request)
        except ValueError as exc:
            return {"error": str(exc)}

    logger.info(
        "MCP create_virtual_feed completed",
        extra={"user_id": user_id, "feed_id": sub.feed_id},
    )
    return {
        "subscription_id": sub.id,
        "feed_id": sub.feed_id,
        "title": sub.feed.title,
        "source_type": sub.feed.source_type,
        "folder_id": sub.folder_id,
    }
