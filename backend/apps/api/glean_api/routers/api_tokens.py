"""
API Tokens router.

Provides endpoints for API token management (create, update, list, revoke).
"""

from typing import Annotated
from uuid import UUID

from arq.connections import ArqRedis
from fastapi import APIRouter, Depends, HTTPException, Request, status

from glean_core import RedisKeys
from glean_core.schemas import UserResponse
from glean_core.schemas.api_token import (
    APITokenCreate,
    APITokenCreateResponse,
    APITokenListResponse,
    APITokenResponse,
    APITokenUpdate,
)
from glean_core.services import APITokenService
from glean_core.services.api_token_service import UNSET

from ..dependencies import get_api_token_service, get_current_user, get_redis_pool
from .auth import enforce_rate_limit

router = APIRouter()
_CREATE_TOKEN_RATE_LIMIT = 10


@router.get("", response_model=APITokenListResponse)
async def list_tokens(
    current_user: Annotated[UserResponse, Depends(get_current_user)],
    token_service: Annotated[APITokenService, Depends(get_api_token_service)],
) -> APITokenListResponse:
    """List all active API tokens for the current user."""
    return await token_service.list_tokens(current_user.id)


@router.post("", response_model=APITokenCreateResponse, status_code=status.HTTP_201_CREATED)
async def create_token(
    request: Request,
    data: APITokenCreate,
    current_user: Annotated[UserResponse, Depends(get_current_user)],
    token_service: Annotated[APITokenService, Depends(get_api_token_service)],
    redis: Annotated[ArqRedis, Depends(get_redis_pool)],
) -> APITokenCreateResponse:
    """Create a new scoped API token. Plain value is only returned once."""
    await enforce_rate_limit(
        redis,
        request,
        RedisKeys.auth_rate_limit("create_token", current_user.id),
        limit=_CREATE_TOKEN_RATE_LIMIT,
        window_seconds=60,
    )
    try:
        return await token_service.create_token(
            user_id=current_user.id,
            name=data.name,
            expires_in_days=data.expires_in_days,
            scopes=data.scopes,
            scoped_feed_ids=data.scoped_feed_ids,
        )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None


@router.patch("/{token_id}", response_model=APITokenResponse)
async def update_token(
    token_id: UUID,
    data: APITokenUpdate,
    current_user: Annotated[UserResponse, Depends(get_current_user)],
    token_service: Annotated[APITokenService, Depends(get_api_token_service)],
) -> APITokenResponse:
    """Update an active API token's name, scopes, or virtual feed scope."""
    fields = data.model_fields_set
    try:
        return await token_service.update_token(
            str(token_id),
            current_user.id,
            name=data.name if "name" in fields and data.name is not None else UNSET,
            scopes=data.scopes if "scopes" in fields and data.scopes is not None else UNSET,
            scoped_feed_ids=data.scoped_feed_ids if "scoped_feed_ids" in fields else UNSET,
        )
    except ValueError as e:
        code = (
            status.HTTP_404_NOT_FOUND
            if str(e) == "Token not found"
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=str(e)) from None


@router.delete("/{token_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_token(
    token_id: UUID,
    current_user: Annotated[UserResponse, Depends(get_current_user)],
    token_service: Annotated[APITokenService, Depends(get_api_token_service)],
) -> None:
    """Revoke an API token."""
    try:
        await token_service.revoke_token(str(token_id), current_user.id)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
