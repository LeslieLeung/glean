"""Schemas for virtual feed entry ingestion."""

from datetime import datetime
from typing import Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator

ContentFormat = Literal["html", "markdown", "text"]


class IngestEntryRequest(BaseModel):
    """Payload for pushing a single entry into a virtual feed."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(..., min_length=1, max_length=1000)
    content: str | None = Field(default=None, max_length=512_000)
    content_format: ContentFormat = "html"
    summary: str | None = Field(default=None, max_length=4000)
    url: str | None = Field(default=None, max_length=2000)
    author: str | None = Field(default=None, max_length=200)
    external_id: str | None = Field(default=None, max_length=500)
    published_at: datetime | None = None
    fetch_fulltext: bool | None = None
    upsert: bool = False

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Title cannot be empty")
        return cleaned

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str | None) -> str | None:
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

    @field_validator("external_id")
    @classmethod
    def validate_external_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class IngestBatchRequest(BaseModel):
    """Payload for pushing multiple entries into a virtual feed."""

    model_config = ConfigDict(extra="forbid")

    entries: list[IngestEntryRequest] = Field(..., min_length=1, max_length=50)


class IngestEntryResponse(BaseModel):
    """Result of ingesting one entry into a virtual feed."""

    entry_id: str
    feed_id: str
    guid: str
    status: Literal["created", "updated", "duplicate"]
    title: str
    url: str
    published_at: datetime


class IngestBatchResponse(BaseModel):
    """Summary and per-item results for batch virtual feed ingestion."""

    feed_id: str
    created: int
    updated: int
    duplicates: int
    items: list[IngestEntryResponse]
