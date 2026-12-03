"""
API Token model definition.

This module defines the APIToken model for storing long-lived API tokens
used for MCP server authentication and other API access.
"""

from datetime import datetime
from enum import Enum

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base, TimestampMixin, generate_uuid


class APITokenScope(str, Enum):
    """Capabilities that can be granted to an API token."""

    MCP_READ = "mcp:read"
    READER_SYNC = "reader:sync"
    EXTENSION_WRITE = "extension:write"
    FEEDS_INGEST = "feeds:ingest"
    FEEDS_MANAGE = "feeds:manage"


DEFAULT_API_TOKEN_SCOPES: tuple[str, ...] = (
    APITokenScope.MCP_READ.value,
    APITokenScope.READER_SYNC.value,
    APITokenScope.EXTENSION_WRITE.value,
)

ALL_API_TOKEN_SCOPES: frozenset[str] = frozenset(scope.value for scope in APITokenScope)


class APIToken(Base, TimestampMixin):
    """
    API Token model for long-lived authentication.

    Used for MCP server access, reader sync, browser extension, and virtual feed ingestion.
    Tokens are hashed and only the prefix is stored for display.

    Attributes:
        id: Unique token identifier (UUID).
        user_id: Owner of the token (foreign key to users).
        name: User-defined name for the token.
        token_hash: SHA-256 or legacy bcrypt hash of the token.
        token_prefix: First 16 characters for display (e.g., "glean_xxxxxxxxxx").
        scopes: Capability scopes granted to this token.
        scoped_feed_ids: Optional list of virtual feed IDs this token may ingest into.
            None means unrestricted across the owner's virtual feeds; [] means none.
        last_used_at: Timestamp of most recent token usage.
        expires_at: Token expiration timestamp (null = never expires).
        is_revoked: Whether the token has been revoked.
    """

    __tablename__ = "api_tokens"

    # Primary key
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=generate_uuid)

    # Foreign key
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )

    # Token metadata
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    token_prefix: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    fever_key_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    scopes: Mapped[list[str]] = mapped_column(
        JSON,
        nullable=False,
        default=lambda: list(DEFAULT_API_TOKEN_SCOPES),
        server_default='["mcp:read", "reader:sync", "extension:write"]',
    )
    scoped_feed_ids: Mapped[list[str] | None] = mapped_column(JSON(none_as_null=True))

    # Usage tracking
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    # Status
    is_revoked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    # Relationships
    user = relationship("User", back_populates="api_tokens")

    def has_scope(self, scope: str | APITokenScope) -> bool:
        """Return whether this token grants the given scope."""
        target = scope.value if isinstance(scope, APITokenScope) else scope
        return target in (self.scopes or [])

    def can_ingest_feed(self, feed_id: str) -> bool:
        """Return whether this token may ingest entries into the given virtual feed."""
        if not self.has_scope(APITokenScope.FEEDS_INGEST):
            return False
        if self.scoped_feed_ids is None:
            return True
        return feed_id in self.scoped_feed_ids
