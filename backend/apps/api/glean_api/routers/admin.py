"""
Admin router.

Provides endpoints for administrative operations.
"""

import contextlib
from datetime import UTC, datetime
from math import ceil
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from arq.connections import ArqRedis
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from glean_core import RedisKeys, get_logger
from glean_core.auth import (
    JWTConfig,
    create_admin_access_token,
    create_admin_refresh_token,
    verify_admin_token,
)
from glean_core.schemas import EmbeddingConfigUpdateRequest, LogoutRequest
from glean_core.schemas.admin import (
    AdminBatchEntryRequest,
    AdminBatchFeedRequest,
    AdminChangePasswordRequest,
    AdminEntryDetailResponse,
    AdminEntryListItem,
    AdminEntryListResponse,
    AdminFeedDetailResponse,
    AdminFeedListItem,
    AdminFeedListResponse,
    AdminFeedUpdateRequest,
    AdminLoginRequest,
    AdminLoginResponse,
    AdminUserResponse,
    DashboardStatsResponse,
    ResetUserPasswordRequest,
    ToggleUserStatusRequest,
    UserListItem,
    UserListResponse,
)
from glean_core.services import AdminService, FeedDeletionEffects, TypedConfigService
from glean_database.session import get_session
from glean_vector.clients.embedding_factory import EmbeddingProviderFactory
from glean_vector.config import (
    embedding_model_fingerprint,
    vector_backend_config,
    vector_store_fingerprint,
)

from ..dependencies import (
    get_admin_service,
    get_current_admin,
    get_jwt_config,
    get_redis_pool,
    get_typed_config_service,
    require_super_admin,
)
from .auth import enforce_auth_rate_limit

router = APIRouter()
logger = get_logger(__name__)
_ADMIN_LOGIN_RATE_LIMIT = 5
_ADMIN_REFRESH_RATE_LIMIT = 30


async def _enqueue_feed_deletion_effects(
    redis: ArqRedis, effects: list[FeedDeletionEffects]
) -> None:
    """Accelerate durable vector cleanup after the DB commit."""
    for deletion in effects:
        if not deletion.entry_ids:
            continue
        try:
            await redis.enqueue_job(
                "cleanup_orphan_embeddings",
                deletion.feed_id,
                list(deletion.entry_ids),
            )
        except Exception:
            logger.warning(
                "Immediate admin vector cleanup enqueue failed; durable outbox will retry",
                extra={"feed_id": deletion.feed_id},
                exc_info=True,
            )


@router.post("/auth/login", response_model=AdminLoginResponse)
async def admin_login(
    http_request: Request,
    request: AdminLoginRequest,
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
    jwt_config: Annotated[JWTConfig, Depends(get_jwt_config)],
) -> AdminLoginResponse:
    """
    Admin login endpoint.

    Args:
        http_request: Incoming HTTP request for rate limiting.
        request: Login credentials.
        admin_service: Admin service instance.
        redis: Redis connection pool.
        jwt_config: JWT configuration.

    Returns:
        Access token and admin info.

    Raises:
        HTTPException: If credentials are invalid.
    """
    await enforce_auth_rate_limit(redis, http_request, "admin_login", _ADMIN_LOGIN_RATE_LIMIT)

    admin = await admin_service.authenticate_admin(request.username, request.password)

    if not admin:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )

    role_value = admin.role.value if hasattr(admin.role, "value") else admin.role
    access_token = create_admin_access_token(admin.id, admin.username, str(role_value), jwt_config)
    refresh_token = create_admin_refresh_token(admin.id, jwt_config)

    # Build response with explicit field values to avoid lazy loading issues
    admin_response = AdminUserResponse(
        id=admin.id,
        username=admin.username,
        role=role_value,
        is_active=admin.is_active,
        last_login_at=admin.last_login_at,
        created_at=admin.created_at,
        updated_at=admin.updated_at,
    )

    return AdminLoginResponse(
        access_token=access_token,
        refresh_token=refresh_token,
        token_type="bearer",
        admin=admin_response,
    )


@router.post("/auth/refresh")
async def admin_refresh_token(
    http_request: Request,
    request: dict[str, str],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
    jwt_config: Annotated[JWTConfig, Depends(get_jwt_config)],
) -> dict[str, str]:
    """
    Refresh admin access token using refresh token.

    Args:
        http_request: Incoming HTTP request for rate limiting.
        request: Request body with refresh_token.
        admin_service: Admin service instance.
        redis: Redis connection pool.
        jwt_config: JWT configuration.

    Returns:
        New access and refresh tokens.

    Raises:
        HTTPException: If refresh token is invalid.
    """
    await enforce_auth_rate_limit(redis, http_request, "admin_refresh", _ADMIN_REFRESH_RATE_LIMIT)

    refresh_token = request.get("refresh_token")
    if not refresh_token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="refresh_token is required",
        )

    payload = verify_admin_token(refresh_token, jwt_config)
    if not payload or payload.get("type") != "admin_refresh":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token",
        )

    jti = payload.get("jti")
    exp = payload.get("exp")
    if not jti or not isinstance(jti, str) or not isinstance(exp, int):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token",
        )

    ttl = max(int(exp - datetime.now(UTC).timestamp()), 1)
    claimed = await redis.set(
        RedisKeys.revoked_refresh_token(jti),
        "1",
        ex=ttl,
        nx=True,
    )
    if not claimed:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token",
        )

    admin_id = payload.get("sub")
    if not admin_id or not isinstance(admin_id, str):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token",
        )

    admin = await admin_service.get_admin_by_id(admin_id)
    if not admin or not admin.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token",
        )

    role_value = admin.role.value if hasattr(admin.role, "value") else admin.role
    new_access_token = create_admin_access_token(
        admin.id, admin.username, str(role_value), jwt_config
    )
    new_refresh_token = create_admin_refresh_token(admin.id, jwt_config)

    return {
        "access_token": new_access_token,
        "refresh_token": new_refresh_token,
        "token_type": "bearer",
    }


@router.post("/auth/logout")
async def admin_logout(
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
    jwt_config: Annotated[JWTConfig, Depends(get_jwt_config)],
    data: LogoutRequest | None = None,
) -> dict[str, str]:
    """Logout admin and revoke the supplied refresh token."""
    if data and data.refresh_token:
        payload = verify_admin_token(data.refresh_token, jwt_config)
        if (
            payload
            and payload.get("type") == "admin_refresh"
            and isinstance(payload.get("jti"), str)
            and isinstance(payload.get("exp"), int)
        ):
            ttl = max(int(payload["exp"] - datetime.now(UTC).timestamp()), 1)
            await redis.set(
                RedisKeys.revoked_refresh_token(payload["jti"]),
                "1",
                ex=ttl,
            )
    return {"message": "Logged out successfully"}


@router.post("/auth/change-password")
async def change_admin_password(
    request: AdminChangePasswordRequest,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> dict[str, str]:
    """Update the authenticated admin's password."""
    updated = await admin_service.change_admin_password(
        current_admin.id,
        request.current_password,
        request.new_password,
    )
    if not updated:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect",
        )
    return {"message": "Password changed successfully"}


@router.get("/me", response_model=AdminUserResponse)
async def get_current_admin_info(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
) -> AdminUserResponse:
    """
    Get current admin information.

    Args:
        current_admin: Current authenticated admin.

    Returns:
        Admin user information.
    """
    return current_admin


@router.get("/health")
async def admin_health() -> dict[str, str]:
    """
    Admin health check endpoint.

    Returns:
        Health status.
    """
    return {"status": "healthy", "message": "Admin API is running"}


@router.get("/stats", response_model=DashboardStatsResponse)
async def get_dashboard_stats(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> DashboardStatsResponse:
    """
    Get dashboard statistics.

    Args:
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Dashboard statistics.
    """
    stats = await admin_service.get_dashboard_stats()
    return DashboardStatsResponse(**stats)


@router.get("/users", response_model=UserListResponse)
async def list_users(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    page: int = Query(1, ge=1, description="Page number"),
    per_page: int = Query(20, ge=1, le=100, description="Items per page"),
    search: str | None = Query(None, description="Search by email"),
) -> UserListResponse:
    """
    List all users with pagination.

    Args:
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.
        page: Page number.
        per_page: Items per page.
        search: Search query.

    Returns:
        Paginated user list.
    """
    users, total = await admin_service.list_users(page=page, per_page=per_page, search=search)

    return UserListResponse(
        items=[UserListItem.model_validate(user) for user in users],
        total=total,
        page=page,
        per_page=per_page,
        total_pages=ceil(total / per_page) if total > 0 else 1,
    )


@router.patch("/users/{user_id}/status", response_model=UserListItem)
async def toggle_user_status(
    user_id: UUID,
    request: ToggleUserStatusRequest,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> UserListItem:
    """
    Enable or disable a user account.

    Args:
        user_id: User ID to update.
        request: New status.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Updated user information.

    Raises:
        HTTPException: If user not found.
    """
    user = await admin_service.toggle_user_status(str(user_id), request.is_active)

    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")

    return UserListItem.model_validate(user)


@router.post("/users/{user_id}/reset-password", status_code=status.HTTP_204_NO_CONTENT)
async def reset_user_password(
    user_id: UUID,
    request: ResetUserPasswordRequest,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> None:
    """Reset a user's local password."""
    try:
        updated = await admin_service.reset_user_password(
            str(user_id), request.password.get_secret_value()
        )
    except PermissionError as error:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(error)) from None

    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")


# M2: Feed management endpoints
@router.get("/feeds", response_model=AdminFeedListResponse)
async def list_feeds(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    page: int = Query(1, ge=1, description="Page number"),
    per_page: int = Query(20, ge=1, le=100, description="Items per page"),
    status_filter: str | None = Query(None, alias="status", description="Filter by status"),
    search: str | None = Query(None, description="Search in title or URL"),
    sort: str = Query("created_at", description="Sort field"),
    order: str = Query("desc", description="Sort order"),
) -> AdminFeedListResponse:
    """
    List all feeds with pagination.

    Args:
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.
        page: Page number.
        per_page: Items per page.
        status_filter: Filter by status.
        search: Search query.
        sort: Sort field.
        order: Sort order.

    Returns:
        Paginated feed list.
    """
    feeds, total = await admin_service.list_feeds(
        page=page,
        per_page=per_page,
        status=status_filter,
        search=search,
        sort=sort,
        order=order,
    )

    return AdminFeedListResponse(
        items=[AdminFeedListItem(**feed) for feed in feeds],
        total=total,
        page=page,
        per_page=per_page,
        total_pages=ceil(total / per_page) if total > 0 else 1,
    )


@router.get("/feeds/{feed_id}", response_model=AdminFeedDetailResponse)
async def get_feed(
    feed_id: UUID,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminFeedDetailResponse:
    """
    Get feed details.

    Args:
        feed_id: Feed ID.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Feed details.

    Raises:
        HTTPException: If feed not found.
    """
    feed = await admin_service.get_feed(str(feed_id))

    if not feed:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feed not found")

    return AdminFeedDetailResponse(**feed)


@router.patch("/feeds/{feed_id}", response_model=AdminFeedDetailResponse)
async def update_feed(
    feed_id: UUID,
    request: AdminFeedUpdateRequest,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminFeedDetailResponse:
    """
    Update a feed.

    Args:
        feed_id: Feed ID.
        request: Update data.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Updated feed.

    Raises:
        HTTPException: If feed not found.
    """
    feed = await admin_service.update_feed(
        str(feed_id), url=request.url, title=request.title, status=request.status
    )

    if not feed:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feed not found")

    return AdminFeedDetailResponse(**feed)


@router.post("/feeds/{feed_id}/reset-error", response_model=AdminFeedDetailResponse)
async def reset_feed_error(
    feed_id: UUID,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminFeedDetailResponse:
    """
    Reset error count for a feed.

    Args:
        feed_id: Feed ID.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Updated feed.

    Raises:
        HTTPException: If feed not found.
    """
    feed = await admin_service.reset_feed_error(str(feed_id))

    if not feed:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feed not found")

    return AdminFeedDetailResponse(**feed)


@router.delete("/feeds/{feed_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_feed(
    feed_id: UUID,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> None:
    """
    Delete a feed.

    Args:
        feed_id: Feed ID.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Raises:
        HTTPException: If feed not found.
    """
    deletion = await admin_service.delete_feed(str(feed_id))

    if deletion is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feed not found")
    await _enqueue_feed_deletion_effects(redis, [deletion])


@router.post("/feeds/batch")
async def batch_feed_operation(
    request: AdminBatchFeedRequest,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> dict[str, int]:
    """
    Perform batch operation on feeds.

    Args:
        request: Batch operation data.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Number of affected feeds.
    """
    count, deletions = await admin_service.batch_feed_operation(request.action, request.feed_ids)
    await _enqueue_feed_deletion_effects(redis, deletions)
    return {"affected": count}


# M2: Entry management endpoints
@router.get("/entries", response_model=AdminEntryListResponse)
async def list_entries(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    page: int = Query(1, ge=1, description="Page number"),
    per_page: int = Query(20, ge=1, le=100, description="Items per page"),
    feed_id: UUID | Literal[""] | None = Query(None, description="Filter by feed"),
    search: str | None = Query(None, description="Search in title"),
    sort: str = Query("created_at", description="Sort field"),
    order: str = Query("desc", description="Sort order"),
) -> AdminEntryListResponse:
    """
    List all entries with pagination.

    Args:
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.
        page: Page number.
        per_page: Items per page.
        feed_id: Filter by feed.
        search: Search query.
        sort: Sort field.
        order: Sort order.

    Returns:
        Paginated entry list.
    """
    entries, total = await admin_service.list_entries(
        page=page,
        per_page=per_page,
        feed_id=str(feed_id) if feed_id is not None else None,
        search=search,
        sort=sort,
        order=order,
    )

    return AdminEntryListResponse(
        items=[AdminEntryListItem(**entry) for entry in entries],
        total=total,
        page=page,
        per_page=per_page,
        total_pages=ceil(total / per_page) if total > 0 else 1,
    )


@router.get("/entries/{entry_id}", response_model=AdminEntryDetailResponse)
async def get_entry(
    entry_id: UUID,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminEntryDetailResponse:
    """
    Get entry details.

    Args:
        entry_id: Entry ID.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Entry details.

    Raises:
        HTTPException: If entry not found.
    """
    entry = await admin_service.get_entry(str(entry_id))

    if not entry:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    return AdminEntryDetailResponse(**entry)


@router.delete("/entries/{entry_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_entry(
    entry_id: UUID,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> None:
    """
    Delete an entry.

    Args:
        entry_id: Entry ID.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Raises:
        HTTPException: If entry not found.
    """
    deleted = await admin_service.delete_entry(str(entry_id))

    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")


@router.post("/entries/batch")
async def batch_entry_operation(
    request: AdminBatchEntryRequest,
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> dict[str, int]:
    """
    Perform batch operation on entries.

    Args:
        request: Batch operation data.
        current_admin: Current authenticated admin.
        admin_service: Admin service instance.

    Returns:
        Number of affected entries.
    """
    count = await admin_service.batch_entry_operation(request.action, request.entry_ids)
    return {"affected": count}


# =========================
# Embedding configuration
# =========================
def _require_embedding_provider(provider: str) -> None:
    if provider.lower() not in EmbeddingProviderFactory.list_providers():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported embedding provider. Select OpenAI or VolcEngine.",
        )


@router.get("/embedding/config")
async def get_embedding_config(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
):
    """
    Get current embedding configuration.

    Returns typed config with defaults for unset fields.
    """
    from glean_core.schemas.config import EmbeddingConfig
    from glean_core.schemas.config import (
        EmbeddingConfigResponse as TypedEmbeddingConfigResponse,
    )
    from glean_core.services import TypedConfigService

    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)
    return TypedEmbeddingConfigResponse.from_config(config)


@router.post("/embedding/test")
async def test_embedding_provider(
    request: EmbeddingConfigUpdateRequest,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
):
    """
    Test embedding provider and infer dimension without saving configuration.

    This endpoint allows the frontend to test the provider configuration
    and display the inferred dimension to the user before saving.
    """
    from glean_vector.services.validation_service import EmbeddingValidationService

    _require_embedding_provider(request.provider or "")
    validation_service = EmbeddingValidationService()

    # Infer dimension from provider
    result = await validation_service.infer_dimension(
        provider=request.provider or "",
        model=request.model or "",
        api_key=request.api_key,
        base_url=request.base_url,
    )

    if not result.success:
        raise HTTPException(
            status_code=400,
            detail=result.message,
        )

    return result


@router.put("/embedding/config")
async def update_embedding_config(
    request: EmbeddingConfigUpdateRequest,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    redis_pool: Annotated[ArqRedis, Depends(get_redis_pool)],
):
    """
    Update embedding provider configuration.

    If dimension is not provided, it will be auto-inferred from the provider.
    If enabled and config changed, triggers validation and rebuild.
    """
    from glean_core.schemas.config import (
        EmbeddingConfig,
        VectorizationStatus,
    )
    from glean_core.schemas.config import (
        EmbeddingConfigResponse as TypedEmbeddingConfigResponse,
    )
    from glean_core.services import TypedConfigService
    from glean_vector.services.validation_service import EmbeddingValidationService

    config_service = TypedConfigService(session)
    current = await config_service.get(EmbeddingConfig)

    # Build updates dict from request
    updates = request.model_dump(exclude_unset=True)
    requested_enabled = updates.pop("enabled", None)
    if requested_enabled is not None and requested_enabled != current.enabled:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Use the dedicated embedding enable/disable endpoint",
        )
    nullable_fields = {"api_key", "base_url"}
    invalid_null_fields = sorted(
        field for field, value in updates.items() if value is None and field not in nullable_fields
    )
    if invalid_null_fields:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=("Embedding config fields cannot be null: " + ", ".join(invalid_null_fields)),
        )

    _require_embedding_provider(updates.get("provider", current.provider))

    base_url_changed = "base_url" in updates and updates["base_url"] != current.base_url
    provider_changed_value = "provider" in updates and updates["provider"] != current.provider
    if (
        (base_url_changed or provider_changed_value)
        and "api_key" not in updates
        and current.api_key
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A new api_key must be supplied when changing embedding provider or base_url",
        )

    rebuild_fields = {"provider", "model", "dimension", "base_url"}
    config_changed = any(
        field in updates and getattr(current, field) != updates[field] for field in rebuild_fields
    )
    if config_changed and current.status in (
        VectorizationStatus.VALIDATING,
        VectorizationStatus.REBUILDING,
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding model configuration cannot change during validation or rebuild",
        )

    # Auto-infer dimension if not provided and provider/model changed
    provider_changed = "provider" in updates or "model" in updates
    if provider_changed and "dimension" not in updates:
        # Use new values or fall back to current
        provider = updates.get("provider", current.provider)
        model = updates.get("model", current.model)
        api_key = updates.get("api_key", current.api_key)
        base_url = updates.get("base_url", current.base_url)

        # Infer dimension
        validation_service = EmbeddingValidationService()
        infer_result = await validation_service.infer_dimension(
            provider=provider,
            model=model,
            api_key=api_key,
            base_url=base_url,
        )

        if not infer_result.success:
            raise HTTPException(
                status_code=400,
                detail=f"Failed to infer dimension: {infer_result.message}",
            )

        # Add inferred dimension to updates
        inferred_dimension = infer_result.details.get("dimension")
        updates["dimension"] = inferred_dimension

    # Dimension inference can turn an otherwise identical provider/model
    # request into a real model-generation change. Recompute from final values
    # and apply the lifecycle gate again.
    config_changed = any(
        field in updates and getattr(current, field) != updates[field] for field in rebuild_fields
    )
    if config_changed and current.status in (
        VectorizationStatus.VALIDATING,
        VectorizationStatus.REBUILDING,
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding model configuration cannot change during validation or rebuild",
        )

    # base_url identifies the embedding implementation for OpenAI-compatible
    # providers. The same model name and dimension at another endpoint is not
    # guaranteed to share a vector space.
    version: str | None = None
    if current.enabled and config_changed:
        version = str(uuid4())
        target_backend = vector_backend_config.backend.lower()
        target_store_fingerprint = vector_store_fingerprint()
        target_model_fingerprint = embedding_model_fingerprint(
            str(updates.get("provider", current.provider)),
            str(updates.get("model", current.model)),
            int(updates.get("dimension", current.dimension)),
            updates.get("base_url", current.base_url),
        )
        updates.update(
            {
                "version": version,
                "status": VectorizationStatus.VALIDATING,
                "target_vector_backend": target_backend,
                "target_vector_store_fingerprint": target_store_fingerprint,
                "target_model_fingerprint": target_model_fingerprint,
                "target_force_rebuild": True,
                "rebuild_id": None,
                "rebuild_started_at": None,
                "rebuild_phase": None,
                "last_error": None,
                "last_error_at": None,
                "error_count": 0,
            }
        )
    updated = await config_service.update_embedding_generation(
        expected_version=current.version,
        expected_rebuild_id=current.rebuild_id,
        expected_statuses={current.status.value},
        expected_values={
            "enabled": current.enabled,
            "provider": current.provider,
            "model": current.model,
            "dimension": current.dimension,
            "api_key": current.api_key,
            "base_url": current.base_url,
        },
        **updates,
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding configuration changed concurrently; retry with the latest values",
        )

    if version is not None:
        await redis_pool.enqueue_job(
            "validate_and_rebuild_embeddings",
            force_rebuild=True,
            expected_version=version,
            expected_backend=updated.target_vector_backend,
            expected_store_fingerprint=updated.target_vector_store_fingerprint,
            expected_model_fingerprint=updated.target_model_fingerprint,
            _job_id=f"validate_embedding_{version}",
        )

    return TypedEmbeddingConfigResponse.from_config(updated)


@router.post("/embedding/enable")
async def enable_embedding(
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    redis_pool: Annotated[ArqRedis, Depends(get_redis_pool)],
):
    """
    Enable vectorization.

    Validates provider and configured vector backend, then triggers rebuild.
    """
    from glean_core.schemas.config import (
        EmbeddingConfig,
        VectorizationStatus,
    )
    from glean_core.schemas.config import (
        EmbeddingConfigResponse as TypedEmbeddingConfigResponse,
    )
    from glean_core.services import TypedConfigService

    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)

    _require_embedding_provider(config.provider)
    if config.enabled:
        return TypedEmbeddingConfigResponse.from_config(config)

    version = str(uuid4())
    target_backend = vector_backend_config.backend.lower()
    target_store_fingerprint = vector_store_fingerprint()
    target_model_fingerprint = embedding_model_fingerprint(
        config.provider,
        config.model,
        config.dimension,
        config.base_url,
    )
    updated = await config_service.update_embedding_generation(
        expected_version=config.version,
        expected_rebuild_id=config.rebuild_id,
        expected_statuses={config.status.value},
        expected_values={
            "enabled": config.enabled,
            "provider": config.provider,
            "model": config.model,
            "dimension": config.dimension,
            "base_url": config.base_url,
        },
        version=version,
        enabled=True,
        status=VectorizationStatus.VALIDATING,
        target_vector_backend=target_backend,
        target_vector_store_fingerprint=target_store_fingerprint,
        target_model_fingerprint=target_model_fingerprint,
        target_force_rebuild=False,
        rebuild_id=None,
        rebuild_started_at=None,
        rebuild_phase=None,
        last_error=None,
        last_error_at=None,
        error_count=0,
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding configuration changed concurrently; retry enabling",
        )

    # Trigger validation and rebuild in background
    await redis_pool.enqueue_job(
        "validate_and_rebuild_embeddings",
        expected_version=version,
        expected_backend=updated.target_vector_backend,
        expected_store_fingerprint=updated.target_vector_store_fingerprint,
        expected_model_fingerprint=updated.target_model_fingerprint,
        _job_id=f"validate_embedding_{version}",
    )

    return TypedEmbeddingConfigResponse.from_config(updated)


@router.post("/embedding/disable")
async def disable_embedding(
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    redis_pool: Annotated[ArqRedis, Depends(get_redis_pool)],
):
    """
    Disable vectorization.

    Stops processing and sets status to DISABLED.
    """
    from glean_core.schemas.config import (
        EmbeddingConfig,
        VectorizationStatus,
    )
    from glean_core.schemas.config import (
        EmbeddingConfigResponse as TypedEmbeddingConfigResponse,
    )
    from glean_core.services import TypedConfigService

    lock = redis_pool.lock(
        RedisKeys.REBUILD_LOCK_KEY,
        timeout=RedisKeys.REBUILD_LOCK_TIMEOUT,
        blocking_timeout=30,
    )
    acquired = await lock.acquire()
    if not acquired:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding rebuild is busy; retry disabling shortly",
        )
    try:
        config_service = TypedConfigService(session)
        updated = await config_service.update(
            EmbeddingConfig,
            version=str(uuid4()),
            enabled=False,
            status=VectorizationStatus.DISABLED,
            target_vector_backend=None,
            target_vector_store_fingerprint=None,
            target_model_fingerprint=None,
            target_force_rebuild=False,
            rebuild_id=None,
            rebuild_started_at=None,
            rebuild_phase=None,
        )
    finally:
        with contextlib.suppress(Exception):
            await lock.release()

    return TypedEmbeddingConfigResponse.from_config(updated)


@router.post("/embedding/validate")
async def validate_embedding_config(
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> dict[str, Any]:
    """
    Test provider and configured vector backend connection without saving.

    Returns validation results.
    """
    from glean_core.schemas.config import EmbeddingConfig
    from glean_core.services import TypedConfigService
    from glean_vector.services import EmbeddingValidationService

    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)

    validation_service = EmbeddingValidationService()
    result = await validation_service.validate_full(config)

    return {
        "success": result.success,
        "message": result.message,
        "details": result.details,
    }


@router.post("/embedding/rebuild")
async def trigger_embedding_rebuild(
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    redis_pool: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> dict[str, Any]:
    """
    Manually trigger embedding rebuild.

    Only works if vectorization is enabled.
    """
    from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus
    from glean_core.services import TypedConfigService

    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)

    if not config.enabled:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vectorization is not enabled",
        )

    _require_embedding_provider(config.provider)
    if config.status in (
        VectorizationStatus.VALIDATING,
        VectorizationStatus.REBUILDING,
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding validation or rebuild already in progress",
        )

    # Generate new version and trigger rebuild, clear stale error fields
    version = str(uuid4())
    target_backend = vector_backend_config.backend.lower()
    target_store_fingerprint = vector_store_fingerprint()
    target_model_fingerprint = embedding_model_fingerprint(
        config.provider,
        config.model,
        config.dimension,
        config.base_url,
    )
    updated = await config_service.update_embedding_generation(
        expected_version=config.version,
        expected_rebuild_id=config.rebuild_id,
        expected_statuses={config.status.value},
        expected_values={
            "enabled": config.enabled,
            "provider": config.provider,
            "model": config.model,
            "dimension": config.dimension,
            "base_url": config.base_url,
        },
        version=version,
        status=VectorizationStatus.VALIDATING,
        target_vector_backend=target_backend,
        target_vector_store_fingerprint=target_store_fingerprint,
        target_model_fingerprint=target_model_fingerprint,
        target_force_rebuild=True,
        rebuild_id=None,
        rebuild_started_at=None,
        rebuild_phase=None,
        last_error=None,
        last_error_at=None,
        error_count=0,
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding configuration changed concurrently; retry rebuilding",
        )
    await redis_pool.enqueue_job(
        "validate_and_rebuild_embeddings",
        True,
        version,
        updated.target_vector_backend,
        updated.target_vector_store_fingerprint,
        updated.target_model_fingerprint,
        _job_id=f"validate_embedding_{version}",
    )

    return {"message": "Rebuild triggered", "status": "validating"}


@router.post("/embedding/cancel-rebuild")
async def cancel_embedding_rebuild(
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    redis_pool: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> dict[str, Any]:
    """
    Cancel ongoing embedding rebuild.
    """
    from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus
    from glean_core.services import TypedConfigService

    lock = redis_pool.lock(
        RedisKeys.REBUILD_LOCK_KEY,
        timeout=RedisKeys.REBUILD_LOCK_TIMEOUT,
        blocking_timeout=30,
    )
    acquired = await lock.acquire()
    if not acquired:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Embedding rebuild is at its destructive boundary; retry cancellation shortly",
        )
    try:
        config_service = TypedConfigService(session)
        config = await config_service.get(EmbeddingConfig)

        if config.status != VectorizationStatus.REBUILDING:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No rebuild in progress",
            )

        # Once a rebuild starts, vector data may already be partial. Invalidate
        # every queued job and require an explicit full rebuild instead of
        # falsely advertising an IDLE, complete store.
        await config_service.update(
            EmbeddingConfig,
            version=str(uuid4()),
            status=VectorizationStatus.ERROR,
            last_error="Embedding rebuild was cancelled; run a full rebuild",
            last_error_at=datetime.now(UTC),
            error_count=config.error_count + 1,
            target_vector_backend=None,
            target_vector_store_fingerprint=None,
            target_model_fingerprint=None,
            target_force_rebuild=False,
            rebuild_id=None,
            rebuild_started_at=None,
            rebuild_phase=None,
        )
    finally:
        with contextlib.suppress(Exception):
            await lock.release()

    return {"message": "Rebuild cancelled; full rebuild required", "status": "error"}


@router.post("/embedding/retry-failed")
async def retry_failed_embeddings(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> dict[str, int]:
    """Requeue failed article embeddings without rebuilding successful ones."""
    from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus

    lock = redis.lock(RedisKeys.REBUILD_LOCK_KEY, timeout=RedisKeys.REBUILD_LOCK_TIMEOUT)
    if not await lock.acquire(blocking=False):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Vector store is busy")
    try:
        config = await TypedConfigService(session).get(EmbeddingConfig)
        if not config.enabled or config.status != VectorizationStatus.IDLE:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Vectorization must be operational before retrying failed articles",
            )
        queued = await admin_service.requeue_failed_embeddings()
    finally:
        with contextlib.suppress(Exception):
            await lock.release()
    if queued:
        try:
            await redis.enqueue_job("batch_generate_embeddings")
        except Exception:
            # The committed pending rows are picked up by periodic maintenance.
            logger.warning("Immediate embedding retry enqueue failed", exc_info=True)
    return {"queued": queued}


@router.get("/embedding/status")
async def get_embedding_status(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    admin_service: Annotated[AdminService, Depends(get_admin_service)],
) -> dict[str, Any]:
    """
    Get embedding system status and rebuild progress.

    Rebuild phase transitions are owned by worker maintenance.
    """
    from glean_core.schemas.config import EmbeddingConfig, VectorizationStatus
    from glean_core.services import TypedConfigService

    config_service = TypedConfigService(session)
    config = await config_service.get(EmbeddingConfig)

    # Get progress from entry counts
    progress = await admin_service.get_embedding_progress()

    recent_failures = (
        await admin_service.get_recent_embedding_failures() if progress["failed"] else []
    )
    for failure in recent_failures:
        message = failure["error"]
        if message:
            if config.api_key:
                message = message.replace(config.api_key, "[redacted]")
            failure["error"] = message[:600]

    current_status = config.status

    return {
        "enabled": config.enabled,
        "status": current_status.value,
        "has_error": current_status == VectorizationStatus.ERROR,
        "error_message": config.last_error,
        "error_count": config.error_count,
        "rebuild_id": config.rebuild_id,
        "rebuild_started_at": (
            config.rebuild_started_at.isoformat() if config.rebuild_started_at else None
        ),
        "rebuild_phase": config.rebuild_phase.value if config.rebuild_phase else None,
        "progress": progress,
        "recent_failures": recent_failures,
    }


# System Settings
@router.get("/settings/registration", response_model=dict[str, bool])
async def get_registration_status(
    current_admin: Annotated[AdminUserResponse, Depends(get_current_admin)],
    config_service: Annotated[TypedConfigService, Depends(get_typed_config_service)],
) -> dict[str, bool]:
    """
    Get registration enabled status.

    Args:
        current_admin: Current authenticated admin.
        config_service: Typed config service instance.

    Returns:
        Registration status.
    """
    enabled = await config_service.is_registration_enabled()
    return {"enabled": enabled}


@router.post("/settings/registration", response_model=dict[str, bool])
async def set_registration_status(
    enabled: bool,
    current_admin: Annotated[AdminUserResponse, Depends(require_super_admin)],
    config_service: Annotated[TypedConfigService, Depends(get_typed_config_service)],
) -> dict[str, bool]:
    """
    Set registration enabled status.

    Args:
        enabled: New status.
        current_admin: Current authenticated admin.
        config_service: Typed config service instance.

    Returns:
        New registration status.
    """
    await config_service.set_registration_enabled(enabled)
    return {"enabled": enabled}
