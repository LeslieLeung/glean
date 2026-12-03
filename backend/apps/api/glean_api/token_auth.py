"""Scoped personal API token authentication helpers for FastAPI endpoints."""

from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from typing import Annotated, Any

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from glean_core.schemas import UserResponse
from glean_core.services import APITokenService, UserService
from glean_database.models import APIToken, APITokenScope

from .dependencies import get_api_token_service, get_user_service

api_token_bearer = HTTPBearer(scheme_name="GleanAPIKey", bearerFormat="glean_…")


@dataclass(frozen=True)
class AuthenticatedAPIToken:
    """Verified API token paired with its active owning user."""

    user: UserResponse
    token: APIToken

    def has_scope(self, scope: APITokenScope) -> bool:
        return self.token.has_scope(scope)

    def can_ingest_feed(self, feed_id: str) -> bool:
        return self.token.can_ingest_feed(feed_id)


async def authenticate_api_token(
    credentials: Annotated[HTTPAuthorizationCredentials, Depends(api_token_bearer)],
    token_service: Annotated[APITokenService, Depends(get_api_token_service)],
    user_service: Annotated[UserService, Depends(get_user_service)],
) -> AuthenticatedAPIToken:
    """Verify a bearer API token and return its active owner and token record."""
    token = await token_service.verify_token(credentials.credentials)
    if token is not None:
        user = await user_service.get_user(token.user_id)
        if user.is_active:
            await token_service.update_last_used(token.id)
            return AuthenticatedAPIToken(user=user, token=token)

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid API key",
        headers={"WWW-Authenticate": "Bearer"},
    )


def require_api_token_scope(
    scope: APITokenScope,
) -> Callable[..., Coroutine[Any, Any, AuthenticatedAPIToken]]:
    """Build a FastAPI dependency that enforces a required API token scope."""

    async def _dependency(
        auth: Annotated[AuthenticatedAPIToken, Depends(authenticate_api_token)],
    ) -> AuthenticatedAPIToken:
        if not auth.has_scope(scope):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"API token lacks required scope: {scope.value}",
            )
        return auth

    return _dependency
