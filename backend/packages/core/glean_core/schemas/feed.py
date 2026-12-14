"""
Feed and subscription schemas.

Request and response models for feed-related operations.
"""

from datetime import datetime
from typing import Any
from urllib.parse import urlparse
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator

from .article_fetch import ArticleFetchRuleUpdate


def _validate_optional_http_url(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise ValueError("URL must be a valid http(s) URL")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URLs must not contain credentials")
    return cleaned


class VirtualFeedIngestConfig(BaseModel):
    """Per-feed configuration for virtual (push-ingested) feeds."""

    model_config = ConfigDict(extra="forbid")

    default_author: str | None = Field(default=None, max_length=200)
    enable_embedding: bool = True
    skip_classification: bool = True
    auto_fetch_fulltext: bool = False
    retention_max_entries: int | None = Field(default=None, ge=10, le=50000)


class CreateVirtualFeedRequest(BaseModel):
    """Create a creator-private virtual feed for external ingestion."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(..., min_length=1, max_length=500)
    description: str | None = Field(default=None, max_length=2000)
    icon_url: str | None = Field(default=None, max_length=500)
    site_url: str | None = Field(default=None, max_length=2000)
    language: str | None = Field(default=None, max_length=10)
    folder_id: str | None = None
    ingest_config: VirtualFeedIngestConfig | None = None

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Title cannot be empty")
        return cleaned

    @field_validator("icon_url", "site_url")
    @classmethod
    def validate_urls(cls, value: str | None) -> str | None:
        return _validate_optional_http_url(value)


class UpdateVirtualFeedRequest(BaseModel):
    """Update metadata or ingest settings of an owned virtual feed."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=500)
    description: str | None = Field(default=None, max_length=2000)
    icon_url: str | None = Field(default=None, max_length=500)
    site_url: str | None = Field(default=None, max_length=2000)
    language: str | None = Field(default=None, max_length=10)
    auto_read_ads: bool | None = None
    ingest_config: VirtualFeedIngestConfig | None = None

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Title cannot be empty")
        return cleaned

    @field_validator("icon_url", "site_url")
    @classmethod
    def validate_urls(cls, value: str | None) -> str | None:
        return _validate_optional_http_url(value)


class FeedBase(BaseModel):
    """Base feed fields."""

    url: HttpUrl
    title: str | None = None
    description: str | None = None


class FeedResponse(BaseModel):
    """Feed response model."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    url: str
    source_type: str = "rss"
    owner_user_id: str | None = None
    ingest_config: dict[str, Any] | None = None
    title: str | None
    site_url: str | None
    description: str | None
    icon_url: str | None
    language: str | None
    status: str
    error_count: int
    fetch_error_message: str | None
    last_fetched_at: datetime | None
    last_success_at: datetime | None
    last_entry_at: datetime | None
    created_at: datetime


class SubscriptionResponse(BaseModel):
    """Subscription response model."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    user_id: str
    feed_id: str
    custom_title: str | None
    folder_id: str | None = None
    created_at: datetime
    feed: FeedResponse
    unread_count: int = 0
    auto_read_ads: bool = False


class DiscoverFeedRequest(BaseModel):
    """Discover feed from URL request."""

    url: HttpUrl
    folder_id: str | None = None


class UpdateSubscriptionRequest(BaseModel):
    """Update subscription request.

    Note: folder_id uses a special sentinel to distinguish between
    "not provided" and "explicitly set to null".
    """

    model_config = ConfigDict(extra="forbid")

    custom_title: str | None = None
    # Use __unset__ sentinel to detect if folder_id was explicitly provided
    folder_id: str | None = "__unset__"
    article_fetch_rules: ArticleFetchRuleUpdate | None = None
    auto_read_ads: bool | None = None


class BatchSubscriptionAutomationRequest(BaseModel):
    """Apply one automation setting to multiple subscriptions."""

    model_config = ConfigDict(extra="forbid")

    subscription_ids: list[UUID] = Field(min_length=1, max_length=500)
    auto_read_ads: bool


class ValidateFeedResponse(BaseModel):
    """Validated feed preview. Validation never creates a subscription."""

    url: str
    title: str
    existing_subscription_id: str | None = None
    existing_folder_id: str | None = None


class FeedRefreshResponse(BaseModel):
    """State of the shared fetch job for a subscribed feed."""

    status: str
    job_id: str
    feed_id: str
    new_entries: int | None = None
    finished_at: datetime | None = None
    message: str | None = None


class OPMLImportFailure(BaseModel):
    url: str
    title: str
    folder_path: list[str]
    reason: str


class OPMLImportResponse(BaseModel):
    success: int
    failed: int
    total: int
    folders_created: int
    failures: list[OPMLImportFailure]


class BatchDeleteSubscriptionsRequest(BaseModel):
    """Batch delete subscriptions request."""

    subscription_ids: list[str]


class BatchDeleteSubscriptionsResponse(BaseModel):
    """Batch delete subscriptions response."""

    deleted_count: int
    failed_count: int


class SubscriptionListResponse(BaseModel):
    """Paginated subscription list response."""

    items: list[SubscriptionResponse]
    total: int
    page: int
    per_page: int
    total_pages: int


class SubscriptionSyncResponse(BaseModel):
    """Sync response for all subscriptions with ETag."""

    items: list[SubscriptionResponse]
    etag: str
