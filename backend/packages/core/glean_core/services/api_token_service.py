"""
API Token service.

Handles API token CRUD operations and verification for MCP authentication.
"""

import hashlib
import hmac
import secrets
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
from glean_database.models import APIToken, User

MAX_ACTIVE_TOKENS_PER_USER = 20
_SHA256_PREFIX = "sha256$"


def _hash_api_token(plain_token: str) -> str:
    """Hash a high-entropy API token with SHA-256."""
    digest = hashlib.sha256(plain_token.encode("utf-8")).hexdigest()
    return f"{_SHA256_PREFIX}{digest}"


def reader_login_name(user: User) -> str:
    """Use the account email, or the stable account ID for email-less OIDC users."""
    return user.email or user.id


def _hash_fever_key(key: str) -> str:
    return hashlib.sha256(key.encode("ascii")).hexdigest()


class APITokenService:
    """API Token management service."""

    def __init__(self, session: AsyncSession):
        """
        Initialize API token service.

        Args:
            session: Database session.
        """
        self.session = session

    async def create_token(
        self,
        user_id: str,
        name: str,
        expires_in_days: int | None = None,
    ) -> APITokenCreateResponse:
        """
        Create a new API token.

        Args:
            user_id: User identifier.
            name: Token name for identification.
            expires_in_days: Number of days until expiration (None = never expires).

        Returns:
            Created token response with plain token (only shown once).
        """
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

        email = await self.session.scalar(select(User.email).where(User.id == user_id))
        # Fever clients send MD5(username:password). Store only a hash of that credential.
        fever_key = hashlib.md5(
            f"{email or user_id}:{plain_token}".encode(), usedforsecurity=False
        ).hexdigest()
        token = APIToken(
            user_id=user_id,
            name=name,
            token_hash=token_hash,
            token_prefix=token_prefix,
            fever_key_hash=_hash_fever_key(fever_key),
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

        return APITokenCreateResponse(
            id=token.id,
            name=token.name,
            token_prefix=token.token_prefix,
            token=plain_token,
            last_used_at=token.last_used_at,
            expires_at=token.expires_at,
            created_at=token.created_at,
        )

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
        """Look up a Fever key by its stored digest."""
        if len(key) != 32 or any(char not in "0123456789abcdefABCDEF" for char in key):
            return None
        return await self._get_active_token(APIToken.fever_key_hash == _hash_fever_key(key.lower()))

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

        return APITokenListResponse(
            tokens=[
                APITokenResponse(
                    id=token.id,
                    name=token.name,
                    token_prefix=token.token_prefix,
                    last_used_at=token.last_used_at,
                    expires_at=token.expires_at,
                    created_at=token.created_at,
                )
                for token in tokens
            ]
        )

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
