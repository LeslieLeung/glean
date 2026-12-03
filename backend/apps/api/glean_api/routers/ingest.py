"""Virtual feed content ingestion and programmatic management endpoints."""

from typing import Annotated
from uuid import UUID

from arq.connections import ArqRedis
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, status

from glean_core import RedisKeys, get_logger
from glean_core.schemas import (
    CreateVirtualFeedRequest,
    IngestBatchRequest,
    IngestBatchResponse,
    IngestEntryRequest,
    IngestEntryResponse,
    SubscriptionResponse,
    UpdateVirtualFeedRequest,
)
from glean_core.services import FeedIngestService, FeedService
from glean_database.models import APITokenScope

from ..dependencies import get_feed_service, get_ingest_service, get_redis_pool
from ..token_auth import AuthenticatedAPIToken, require_api_token_scope
from .auth import enforce_rate_limit

router = APIRouter()
logger = get_logger(__name__)

_INGEST_RATE_LIMIT_PER_MINUTE = 60

IngestAuth = Annotated[
    AuthenticatedAPIToken,
    Depends(require_api_token_scope(APITokenScope.FEEDS_INGEST)),
]
ManageAuth = Annotated[
    AuthenticatedAPIToken,
    Depends(require_api_token_scope(APITokenScope.FEEDS_MANAGE)),
]


def _resolve_single_scoped_feed(auth: AuthenticatedAPIToken) -> str:
    feed_ids = auth.token.scoped_feed_ids
    if feed_ids is None or len(feed_ids) != 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "Target feed_id is required unless the API token is scoped to exactly one "
                "virtual feed"
            ),
        )
    return feed_ids[0]


def _ensure_feed_ingest_authorized(auth: AuthenticatedAPIToken, feed_id: str) -> None:
    if not auth.can_ingest_feed(feed_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="API token is not authorized to ingest into this feed",
        )


@router.post("/entries", response_model=IngestEntryResponse)
async def ingest_entry_default_feed(
    request: Request,
    response: Response,
    data: IngestEntryRequest,
    auth: IngestAuth,
    ingest_service: Annotated[FeedIngestService, Depends(get_ingest_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> IngestEntryResponse:
    """Ingest a single entry using a token scoped to a single virtual feed."""
    feed_id = _resolve_single_scoped_feed(auth)
    return await _ingest_single(
        request=request,
        response=response,
        feed_id=feed_id,
        data=data,
        auth=auth,
        ingest_service=ingest_service,
        redis=redis,
        idempotency_key=idempotency_key,
    )


@router.post("/feeds/{feed_id}/entries", response_model=IngestEntryResponse)
async def ingest_entry(
    feed_id: UUID,
    request: Request,
    response: Response,
    data: IngestEntryRequest,
    auth: IngestAuth,
    ingest_service: Annotated[FeedIngestService, Depends(get_ingest_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> IngestEntryResponse:
    """Ingest a single entry into a specific owned virtual feed."""
    return await _ingest_single(
        request=request,
        response=response,
        feed_id=str(feed_id),
        data=data,
        auth=auth,
        ingest_service=ingest_service,
        redis=redis,
        idempotency_key=idempotency_key,
    )


async def _ingest_single(
    *,
    request: Request,
    response: Response,
    feed_id: str,
    data: IngestEntryRequest,
    auth: AuthenticatedAPIToken,
    ingest_service: FeedIngestService,
    redis: ArqRedis,
    idempotency_key: str | None,
) -> IngestEntryResponse:
    _ensure_feed_ingest_authorized(auth, feed_id)
    await enforce_rate_limit(
        redis,
        request,
        RedisKeys.ingest_rate_limit(auth.token.id),
        limit=_INGEST_RATE_LIMIT_PER_MINUTE,
        window_seconds=60,
    )
    try:
        result = await ingest_service.ingest_entry(
            feed_id,
            auth.user.id,
            data,
            idempotency_key=idempotency_key,
        )
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from None

    response.status_code = (
        status.HTTP_201_CREATED if result.status == "created" else status.HTTP_200_OK
    )
    return result


@router.post("/feeds/{feed_id}/entries/batch", response_model=IngestBatchResponse)
async def ingest_entries_batch(
    feed_id: UUID,
    request: Request,
    data: IngestBatchRequest,
    auth: IngestAuth,
    ingest_service: Annotated[FeedIngestService, Depends(get_ingest_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> IngestBatchResponse:
    """Ingest up to 50 entries into an owned virtual feed."""
    feed_id_str = str(feed_id)
    _ensure_feed_ingest_authorized(auth, feed_id_str)
    await enforce_rate_limit(
        redis,
        request,
        RedisKeys.ingest_rate_limit(auth.token.id),
        limit=_INGEST_RATE_LIMIT_PER_MINUTE,
        window_seconds=60,
    )
    try:
        return await ingest_service.ingest_batch(feed_id_str, auth.user.id, data.entries)
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from None


@router.delete(
    "/feeds/{feed_id}/entries/{entry_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_ingested_entry(
    feed_id: UUID,
    entry_id: UUID,
    auth: IngestAuth,
    ingest_service: Annotated[FeedIngestService, Depends(get_ingest_service)],
) -> None:
    """Delete a single entry from an owned virtual feed."""
    feed_id_str = str(feed_id)
    _ensure_feed_ingest_authorized(auth, feed_id_str)
    try:
        await ingest_service.delete_entry(feed_id_str, auth.user.id, str(entry_id))
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from None


@router.post("/feeds", response_model=SubscriptionResponse, status_code=status.HTTP_201_CREATED)
async def create_virtual_feed_with_token(
    data: CreateVirtualFeedRequest,
    auth: ManageAuth,
    feed_service: Annotated[FeedService, Depends(get_feed_service)],
) -> SubscriptionResponse:
    """Create a creator-private virtual feed using a feeds:manage API token."""
    try:
        return await feed_service.create_virtual_feed(auth.user.id, data)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from None


@router.patch("/feeds/{feed_id}", response_model=SubscriptionResponse)
async def update_virtual_feed_with_token(
    feed_id: UUID,
    data: UpdateVirtualFeedRequest,
    auth: ManageAuth,
    feed_service: Annotated[FeedService, Depends(get_feed_service)],
) -> SubscriptionResponse:
    """Update an owned virtual feed using a feeds:manage API token."""
    try:
        return await feed_service.update_virtual_feed(str(feed_id), auth.user.id, data)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from None


@router.delete("/feeds/{feed_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_virtual_feed_with_token(
    feed_id: UUID,
    auth: ManageAuth,
    feed_service: Annotated[FeedService, Depends(get_feed_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> None:
    """Delete an owned virtual feed using a feeds:manage API token."""
    try:
        orphaned_feed_id, entry_ids = await feed_service.delete_virtual_feed(
            str(feed_id), auth.user.id
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from None

    if orphaned_feed_id and entry_ids:
        try:
            await redis.enqueue_job(
                "cleanup_orphan_embeddings",
                orphaned_feed_id,
                entry_ids,
            )
        except Exception:
            logger.warning(
                "Immediate vector cleanup enqueue failed; durable outbox will retry",
                extra={"feed_id": orphaned_feed_id},
                exc_info=True,
            )
