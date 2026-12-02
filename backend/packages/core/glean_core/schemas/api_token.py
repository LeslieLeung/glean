"""
API Token schemas.

Pydantic models for API token request/response handling.
"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

TokenScope = Literal[
    "mcp:read",
    "reader:sync",
    "extension:write",
    "feeds:ingest",
    "feeds:manage",
]


class APITokenCreate(BaseModel):
    """Schema for creating a new API token."""

    name: str = Field(..., min_length=1, max_length=100)
    expires_in_days: int | None = Field(None, ge=1, le=365)
    scopes: list[TokenScope] | None = None
    scoped_feed_ids: list[str] | None = None

    @field_validator("scopes")
    @classmethod
    def validate_scopes_non_empty(cls, value: list[TokenScope] | None) -> list[TokenScope] | None:
        if value is not None and len(value) == 0:
            raise ValueError("At least one scope must be selected")
        return value


class APITokenUpdate(BaseModel):
    """Schema for updating an existing API token."""

    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=100)
    scopes: list[TokenScope] | None = None
    scoped_feed_ids: list[str] | None = None

    @field_validator("scopes")
    @classmethod
    def validate_scopes_non_empty(cls, value: list[TokenScope] | None) -> list[TokenScope] | None:
        if value is not None and len(value) == 0:
            raise ValueError("At least one scope must be selected")
        return value


class APITokenResponse(BaseModel):
    """Response schema for a single API token (without the actual token)."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    token_prefix: str
    scopes: list[str]
    scoped_feed_ids: list[str] | None = None
    supports_fever: bool = False
    last_used_at: datetime | None
    expires_at: datetime | None
    created_at: datetime


class APITokenCreateResponse(APITokenResponse):
    """Response schema when creating a token (includes the plain token)."""

    token: str  # Only returned once during creation


class APITokenListResponse(BaseModel):
    """Response schema for API token list."""

    tokens: list[APITokenResponse]
