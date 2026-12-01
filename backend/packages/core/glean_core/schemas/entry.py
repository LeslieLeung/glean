"""
Entry schemas.

Request and response models for entry-related operations.
"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict

from .systemone import EntryClassification

RecommendationReason = Literal[
    "publication",
    "liked",
    "disliked",
    "similar_liked",
    "similar_disliked",
    "advertisement",
]


class EntryBase(BaseModel):
    """Base entry fields."""

    title: str
    url: str


class EntryResponse(BaseModel):
    """Entry response model."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    feed_id: str
    url: str
    title: str
    author: str | None
    content: str | None
    summary: str | None
    fulltext_pending: bool | None = None
    published_at: datetime | None
    created_at: datetime
    # User-specific fields (from UserEntry)
    is_read: bool = False
    is_liked: bool | None = None
    read_later: bool = False
    read_later_until: datetime | None = None
    read_at: datetime | None = None
    is_bookmarked: bool = False
    bookmark_id: str | None = None
    # Recommendation score, using the existing API field name.
    preference_score: float | None = None
    recommendation_reason: RecommendationReason | None = None
    # Feed info for display in aggregated views
    feed_title: str | None = None
    feed_icon_url: str | None = None
    classification: EntryClassification | None = None
    classification_status: str | None = None


class EntryListResponse(BaseModel):
    """Paginated entry list response."""

    items: list[EntryResponse]
    total: int
    page: int
    per_page: int
    total_pages: int
    next_cursor: str | None = None


class ContentCategoryOption(BaseModel):
    """Content category available to readers as a filter."""

    id: str
    label: str


class UpdateEntryStateRequest(BaseModel):
    """Update entry state request."""

    is_read: bool | None = None
    is_liked: bool | None = None
    read_later: bool | None = None
    # Days until read-later expires (0 = never expire)
    read_later_days: int | None = None
