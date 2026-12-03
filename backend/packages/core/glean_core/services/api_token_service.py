"""
API Token service.

Handles API token CRUD operations, scope validation, and verification across
MCP, reader sync, browser extension, and virtual feed ingestion.
"""

import hashlib
import hmac
import secrets
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import ColumnElement

from glean_core.auth.password import verify_password_async
from glean_core.schemas.api_token import (
    APITokenCreateResponse,
    APITokenListResponse,
    APITokenResponse,
)
from glean_database.models import (
    ALL_API_TOKEN_SCOPES,
    DEFAULT_API_TOKEN_SCOPES,
    APIToken,
    APITokenScope,
    Feed,
    FeedSourceType,
    User,
)

MAX_ACTIVE_TOKENS_PER_USER = 50
_SHA256_PREFIX = "sha256$"
UNSET: object = object()
_SCOPE_ORDER: tuple[str, ...] = tuple(scope.value for scope in APITokenScope)


def _hash_api_token(plain_token: str) -> str:
    """Hash a high-entropy API token with SHA-256."""
    digest = hashlib.sha256(plain_token.encode("utf-8")).hexdigest()
    return f"{_SHA256_PREFIX}{digest}"


def reader_login_name(user: User) -> str:
    """Use the account email, or the stable account ID for email-less OIDC users."""
    return user.email or user.id


def _hash_fever_key(key: str) -> str:
    return hashlib.sha256(key.encode("ascii")).hexdigest()


def _normalize_scopes(scopes: Sequence[str] | None) -> list[str]:
    """Validate and canonically order API token scopes."""
    if scopes is None:
        return list(DEFAULT_API_TOKEN_SCOPES)
    unique = set(scopes)
    if not unique:
        raise ValueError("At least one scope must be selected")
    invalid = unique - ALL_API_TOKEN_SCOPES
    if invalid:
        raise ValueError(f"Unsupported token scope(s): {', '.join(sorted(invalid))}")
    return [scope for scope in _SCOPE_ORDER if scope in unique]


def _token_to_response(token: APIToken) -> APITokenResponse:
    return APITokenResponse(
        id=token.id,
        name=token.name,
        token_prefix=token.token_prefix,
        scopes=list(token.scopes or []),
        scoped_feed_ids=list(token.scoped_feed_ids) if token.scoped_feed_ids is not None else None,
        supports_fever=bool(token.fever_key_hash and token.has_scope(APITokenScope.READER_SYNC)),
        last_used_at=token.last_used_at,
        expires_at=token.expires_at,
        created_at=token.created_at,
    )


class APITokenService:
    """API Token management service."""

    def __init__(self, session: AsyncSession):
        """
        Initialize API token service.

        Args:
            session: Database session.
        """
        self.session = session

    async def _validate_scoped_feed_ids(
        self,
        user_id: str,
        scopes: list[str],
        scoped_feed_ids: Sequence[str] | None,
    ) -> list[str] | None:
        if scoped_feed_ids is None:
            return None
        if APITokenScope.FEEDS_INGEST.value not in scopes:
            raise ValueError("scoped_feed_ids requires the feeds:ingest scope")

        deduped = list(
            dict.fromkeys(feed_id.strip() for feed_id in scoped_feed_ids if feed_id.strip())
        )
        if not deduped:
            return []

        rows = (
            await self.session.scalars(
                select(Feed.id).where(
                    Feed.id.in_(deduped),
                    Feed.source_type == FeedSourceType.VIRTUAL.value,
                    Feed.owner_user_id == user_id,
                )
            )
        ).all()
        valid_ids = set(rows)
        missing = [feed_id for feed_id in deduped if feed_id not in valid_ids]
        if missing:
            raise ValueError("One or more scoped virtual feeds were not found")
        return deduped

    async def create_token(
        self,
        user_id: str,
        name: str,
        expires_in_days: int | None = None,
        scopes: Sequence[str] | None = None,
        scoped_feed_ids: Sequence[str] | None = None,
    ) -> APITokenCreateResponse:
        """
        Create a new API token.

        Args:
            user_id: User identifier.
            name: Token name for identification.
            expires_in_days: Number of days until expiration (None = never expires).
            scopes: Optional list of capability scopes (defaults to legacy reader/MCP/extension set).
            scoped_feed_ids: Optional list of virtual feed IDs for feeds:ingest restriction.

        Returns:
            Created token response with plain token (only shown once).
        """
        normalized_scopes = _normalize_scopes(scopes)
        normalized_feed_ids = await self._validate_scoped_feed_ids(
            user_id, normalized_scopes, scoped_feed_ids
        )

        count_stmt = (
            select(func.count())
            .select_from(APIToken)
            .where(APIToken.user_id == user_id, APIToken.is_revoked.is_(False))
        )
        active_count = (await self.session.execute(count_stmt)).scalar() or 0
        if active_count >= MAX_ACTIVE_TOKENS_PER_USER:
            raise ValueError(
                f"Maximum number of active API tokens ({MAX_ACTIVE_TOKENS_PER_USER}) reached"
            )

        # Generate token: glean_<32 random characters>
        plain_token = f"glean_{secrets.token_urlsafe(32)}"
        token_hash = _hash_api_token(plain_token)
        token_prefix = plain_token[:16]  # "glean_xxxxxxxxxx" (16 chars for ~60 bits entropy)

        # Calculate expiration
        expires_at = None
        if expires_in_days:
            expires_at = datetime.now(UTC) + timedelta(days=expires_in_days)

        # Fever clients send MD5(username:password). Only materialize it for reader:sync tokens.
        fever_key_hash: str | None = None
        if APITokenScope.READER_SYNC.value in normalized_scopes:
            email = await self.session.scalar(select(User.email).where(User.id == user_id))
            fever_key = hashlib.md5(
                f"{email or user_id}:{plain_token}".encode(), usedforsecurity=False
            ).hexdigest()
            fever_key_hash = _hash_fever_key(fever_key)

        token = APIToken(
            user_id=user_id,
            name=name,
            token_hash=token_hash,
            token_prefix=token_prefix,
            fever_key_hash=fever_key_hash,
            scopes=normalized_scopes,
            scoped_feed_ids=normalized_feed_ids,
            expires_at=expires_at,
            is_revoked=False,
        )
        self.session.add(token)
        try:
            await self.session.commit()
            await self.session.refresh(token)
        except Exception:
            await self.session.rollback()
            raise

        base = _token_to_response(token)
        return APITokenCreateResponse(
            **base.model_dump(),
            token=plain_token,
        )

    async def update_token(
        self,
        token_id: str,
        user_id: str,
        *,
        name: str | object = UNSET,
        scopes: Sequence[str] | object = UNSET,
        scoped_feed_ids: Sequence[str] | None | object = UNSET,
    ) -> APITokenResponse:
        """Update an active API token's name, scopes, or virtual feed restrictions."""
        stmt = select(APIToken).where(
            APIToken.id == token_id,
            APIToken.user_id == user_id,
            APIToken.is_revoked.is_(False),
        )
        token = (await self.session.execute(stmt)).scalar_one_or_none()
        if not token:
            raise ValueError("Token not found")

        if name is not UNSET:
            assert isinstance(name, str)
            token.name = name

        next_scopes = list(token.scopes or [])
        if scopes is not UNSET:
            assert not isinstance(scopes, object) or isinstance(scopes, Sequence)
            next_scopes = _normalize_scopes(scopes)  # type: ignore[arg-type]
            token.scopes = next_scopes
            if APITokenScope.READER_SYNC.value not in next_scopes:
                token.fever_key_hash = None

        if scoped_feed_ids is not UNSET:
            token.scoped_feed_ids = await self._validate_scoped_feed_ids(
                user_id,
                next_scopes,
                scoped_feed_ids,  # type: ignore[arg-type]
            )
        elif APITokenScope.FEEDS_INGEST.value not in next_scopes:
            token.scoped_feed_ids = None

        try:
            await self.session.commit()
            await self.session.refresh(token)
        except Exception:
            await self.session.rollback()
            raise

        return _token_to_response(token)

    async def prune_feed_from_tokens(self, user_id: str, feed_id: str) -> None:
        """Remove a deleted virtual feed ID from scoped tokens without widening access."""
        stmt = select(APIToken).where(
            APIToken.user_id == user_id,
            APIToken.scoped_feed_ids.is_not(None),
        )
        tokens = (await self.session.scalars(stmt)).all()
        for token in tokens:
            if token.scoped_feed_ids is not None and feed_id in token.scoped_feed_ids:
                token.scoped_feed_ids = [fid for fid in token.scoped_feed_ids if fid != feed_id]

    async def verify_token(self, plain_token: str) -> APIToken | None:
        """
        Verify an API token and return the token record if valid.

        Args:
            plain_token: The plain text token to verify.

        Returns:
            APIToken record if valid, None otherwise.
        """
        # Check token format
        if not plain_token.startswith("glean_"):
            return None

        prefix = plain_token[:16]

        # Check the owner on every verification, including tokens issued before suspension.
        stmt = (
            select(APIToken)
            .join(User, APIToken.user_id == User.id)
            .where(
                APIToken.token_prefix == prefix,
                APIToken.is_revoked.is_(False),
                User.is_active.is_(True),
            )
        )
        result = await self.session.execute(stmt)
        tokens = result.scalars().all()

        # Verify hash for each matching token
        # Use constant-time comparison to prevent timing attacks
        matched_token = None
        expected_sha256 = _hash_api_token(plain_token)
        for token in tokens:
            if token.token_hash.startswith(_SHA256_PREFIX):
                is_valid = hmac.compare_digest(expected_sha256, token.token_hash)
            else:
                is_valid = await verify_password_async(plain_token, token.token_hash)

            if is_valid and not (token.expires_at and token.expires_at < datetime.now(UTC)):
                matched_token = token

        return matched_token

    async def verify_fever_key(self, key: str) -> APIToken | None:
        """Look up a Fever key by its stored digest and require reader:sync scope."""
        if len(key) != 32 or any(char not in "0123456789abcdefABCDEF" for char in key):
            return None
        token = await self._get_active_token(
            APIToken.fever_key_hash == _hash_fever_key(key.lower())
        )
        if token is None or not token.has_scope(APITokenScope.READER_SYNC):
            return None
        return token

    async def get_active_token(self, token_id: str) -> APIToken | None:
        """Recheck expiration, revocation and account status for an authenticated token ID."""
        return await self._get_active_token(APIToken.id == token_id)

    async def _get_active_token(self, condition: ColumnElement[bool]) -> APIToken | None:
        return await self.session.scalar(
            select(APIToken)
            .join(User, APIToken.user_id == User.id)
            .where(
                condition,
                User.is_active.is_(True),
                APIToken.is_revoked.is_(False),
                (APIToken.expires_at.is_(None)) | (APIToken.expires_at > datetime.now(UTC)),
            )
        )

    async def update_last_used(self, token_id: str) -> None:
        """
        Update the last_used_at timestamp for a token.

        Args:
            token_id: Token identifier.
        """
        stmt = (
            update(APIToken).where(APIToken.id == token_id).values(last_used_at=datetime.now(UTC))
        )
        try:
            await self.session.execute(stmt)
            await self.session.commit()
        except Exception:
            await self.session.rollback()
            raise

    async def list_tokens(self, user_id: str) -> APITokenListResponse:
        """
        List all tokens for a user.

        Args:
            user_id: User identifier.

        Returns:
            List of tokens (without hashes).
        """
        stmt = (
            select(APIToken)
            .where(APIToken.user_id == user_id, APIToken.is_revoked.is_(False))
            .order_by(APIToken.created_at.desc())
        )
        result = await self.session.execute(stmt)
        tokens = result.scalars().all()

        return APITokenListResponse(tokens=[_token_to_response(token) for token in tokens])

    async def revoke_token(self, token_id: str, user_id: str) -> bool:
        """
        Revoke an API token.

        Args:
            token_id: Token identifier.
            user_id: User identifier for authorization.

        Returns:
            True if token was revoked, False if not found.

        Raises:
            ValueError: If token not found or unauthorized.
        """
        stmt = select(APIToken).where(APIToken.id == token_id, APIToken.user_id == user_id)
        result = await self.session.execute(stmt)
        token = result.scalar_one_or_none()

        if not token:
            raise ValueError("Token not found")

        token.is_revoked = True
        try:
            await self.session.commit()
        except Exception:
            await self.session.rollback()
            raise
        return True

    async def get_user_id_from_token(self, plain_token: str) -> str | None:
        """
        Get the user ID associated with a token.

        Args:
            plain_token: The plain text token.

        Returns:
            User ID if token is valid, None otherwise.
        """
        token = await self.verify_token(plain_token)
        if token:
            return token.user_id
        return None
