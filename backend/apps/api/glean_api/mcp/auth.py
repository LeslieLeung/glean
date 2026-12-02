"""
MCP API Token authentication.

Provides scoped token verification for MCP server authentication using Glean API tokens.
"""

from mcp.server.auth.provider import AccessToken, TokenVerifier

from glean_core import get_logger
from glean_database.models import APITokenScope
from glean_database.session import get_session_context

logger = get_logger(__name__)

_MCP_ELIGIBLE_SCOPES: frozenset[str] = frozenset(
    {
        APITokenScope.MCP_READ.value,
        APITokenScope.FEEDS_INGEST.value,
        APITokenScope.FEEDS_MANAGE.value,
    }
)
_SCOPE_PREFIX = "scope:"
_FEED_PREFIX = "feed:"
_FEED_RESTRICTED_MARKER = "feed_restricted"


class APITokenVerifier(TokenVerifier):
    """
    Verify API tokens for MCP authentication.

    Uses Glean's scoped API token system for authentication instead of JWT.
    """

    async def verify_token(self, token: str) -> AccessToken | None:
        """
        Verify an API token and return access information.

        Args:
            token: The bearer token from the Authorization header.

        Returns:
            AccessToken if valid and granted at least one MCP-eligible scope, None otherwise.
        """
        # Import here to avoid circular imports
        from glean_core.services import APITokenService

        try:
            async with get_session_context() as session:
                service = APITokenService(session)
                api_token = await service.verify_token(token)

                if not api_token:
                    logger.debug("MCP token verification failed: invalid token")
                    return None

                token_scopes = list(api_token.scopes or [])
                if not _MCP_ELIGIBLE_SCOPES.intersection(token_scopes):
                    logger.debug(
                        "MCP token verification failed: token has no MCP-eligible scopes",
                        extra={"token_prefix": api_token.token_prefix},
                    )
                    return None

                # Update last used timestamp
                await service.update_last_used(api_token.id)

                logger.debug(
                    "MCP token verified successfully",
                    extra={"user_id": api_token.user_id, "token_prefix": api_token.token_prefix},
                )

                access_scopes: list[str] = [
                    f"user:{api_token.user_id}",
                    *(f"{_SCOPE_PREFIX}{scope}" for scope in token_scopes),
                ]
                if api_token.scoped_feed_ids is not None:
                    access_scopes.append(_FEED_RESTRICTED_MARKER)
                    access_scopes.extend(
                        f"{_FEED_PREFIX}{feed_id}" for feed_id in api_token.scoped_feed_ids
                    )

                return AccessToken(
                    token=token,
                    client_id="glean-mcp",
                    scopes=access_scopes,
                    expires_at=int(api_token.expires_at.timestamp())
                    if api_token.expires_at
                    else None,
                )

        except Exception:
            logger.exception("MCP token verification error")
            return None


def extract_user_id_from_scopes(scopes: list[str]) -> str | None:
    """Extract user ID from access token scopes."""
    for scope in scopes:
        if scope.startswith("user:"):
            return scope[5:]
    return None


def has_mcp_scope(scopes: list[str], required: APITokenScope) -> bool:
    """Return whether MCP access token scopes include the required API token scope."""
    return f"{_SCOPE_PREFIX}{required.value}" in scopes


def extract_scoped_feed_ids(scopes: list[str]) -> list[str] | None:
    """Return allowed virtual feed IDs if feed-restricted, or None if unrestricted."""
    if _FEED_RESTRICTED_MARKER not in scopes:
        return None
    return [scope[len(_FEED_PREFIX) :] for scope in scopes if scope.startswith(_FEED_PREFIX)]


def can_ingest_feed_in_mcp(scopes: list[str], feed_id: str) -> bool:
    """Return whether MCP access token scopes allow ingesting into feed_id."""
    if not has_mcp_scope(scopes, APITokenScope.FEEDS_INGEST):
        return False
    allowed = extract_scoped_feed_ids(scopes)
    if allowed is None:
        return True
    return feed_id in allowed
