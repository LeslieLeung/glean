"""
Feed model definition.

This module defines the Feed model for storing RSS feed information.
"""

from datetime import datetime
from enum import Enum
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    DateTime,
    ForeignKey,
    Identity,
    Integer,
    Select,
    String,
    select,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base, TimestampMixin, generate_uuid

VIRTUAL_FEED_URL_PREFIX = "virtual://glean/feeds/"


def virtual_feed_url(feed_id: str) -> str:
    """Return the canonical internal URI for a virtual feed."""
    return f"{VIRTUAL_FEED_URL_PREFIX}{feed_id}"


class FeedSourceType(str, Enum):
    """Feed source type enumeration."""

    RSS = "rss"
    VIRTUAL = "virtual"


class FeedStatus(str, Enum):
    """Feed status enumeration."""

    ACTIVE = "active"
    ERROR = "error"
    DISABLED = "disabled"


class Feed(Base, TimestampMixin):
    """
    RSS feed model.

    Stores feed metadata and fetch status. Feeds are shared globally
    across all users to avoid duplicate fetching.

    Attributes:
        id: Unique feed identifier (UUID).
        url: Feed URL (unique, indexed).
        title: Feed title from source.
        site_url: Website URL associated with feed.
        description: Feed description.
        icon_url: Favicon or feed icon URL.
        language: Feed language code (e.g., 'en', 'zh').
        status: Current feed status.
        error_count: Consecutive fetch error count.
        fetch_error_message: Last error message if any.
        last_fetched_at: Timestamp of last fetch attempt.
        last_entry_at: Timestamp of most recent entry published.
        next_fetch_at: Scheduled timestamp for next fetch.
        etag: HTTP ETag for conditional requests.
        last_modified: HTTP Last-Modified header value.
    """

    __tablename__ = "feeds"

    # Primary key
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=generate_uuid)
    reader_id: Mapped[int] = mapped_column(BigInteger, Identity(start=2), unique=True)

    # Feed metadata
    url: Mapped[str] = mapped_column(String(2000), unique=True, nullable=False, index=True)
    source_type: Mapped[str] = mapped_column(
        String(20),
        default=FeedSourceType.RSS.value,
        server_default=FeedSourceType.RSS.value,
        nullable=False,
        index=True,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        String(36),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=True,
        index=True,
    )
    ingest_config: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    title: Mapped[str | None] = mapped_column(String(500))
    site_url: Mapped[str | None] = mapped_column(String(2000))
    description: Mapped[str | None] = mapped_column(String(2000))
    icon_url: Mapped[str | None] = mapped_column(String(500))

    # Language
    language: Mapped[str | None] = mapped_column(String(10))

    # Fetch status
    status: Mapped[FeedStatus] = mapped_column(
        String(20), default=FeedStatus.ACTIVE, nullable=False
    )
    error_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    fetch_error_message: Mapped[str | None] = mapped_column(String(1000))
    last_fetched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_entry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_fetch_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)

    # Conditional request headers
    etag: Mapped[str | None] = mapped_column(String(255))
    last_modified: Mapped[str | None] = mapped_column(String(255))

    # Relationships
    entries = relationship("Entry", back_populates="feed", cascade="all, delete-orphan")
    subscriptions = relationship(
        "Subscription", back_populates="feed", cascade="all, delete-orphan"
    )

    @property
    def embedding_enabled(self) -> bool:
        """Return whether entries belonging to this feed should be embedded."""
        if self.source_type == FeedSourceType.VIRTUAL.value and isinstance(
            self.ingest_config, dict
        ):
            return self.ingest_config.get("enable_embedding", True) is not False
        return True

    @property
    def classification_enabled(self) -> bool:
        """Return whether entries belonging to this feed should be classified."""
        if self.source_type == FeedSourceType.VIRTUAL.value:
            if isinstance(self.ingest_config, dict):
                return self.ingest_config.get("skip_classification", True) is False
            return False
        return True


def embedding_opted_out_feed_ids_stmt() -> Select[tuple[str]]:
    """Return a subquery of virtual feed IDs that explicitly disabled embedding."""
    return select(Feed.id).where(
        Feed.source_type == FeedSourceType.VIRTUAL.value,
        Feed.ingest_config["enable_embedding"].as_string() == "false",
    )


def classification_opted_out_feed_ids_stmt() -> Select[tuple[str]]:
    """Return a subquery of virtual feed IDs that skip classification (default for virtual feeds)."""
    skip_flag = Feed.ingest_config["skip_classification"].as_string()
    return select(Feed.id).where(
        Feed.source_type == FeedSourceType.VIRTUAL.value,
        (skip_flag.is_(None)) | (skip_flag != "false"),
    )
