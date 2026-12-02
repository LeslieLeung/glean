"""
Pydantic schemas for API requests and responses.
"""

from .api_token import (
    APITokenCreate,
    APITokenCreateResponse,
    APITokenListResponse,
    APITokenResponse,
    APITokenUpdate,
    TokenScope,
)
from .auth import LoginRequest, LogoutRequest, RefreshTokenRequest, RegisterRequest, TokenResponse
from .bookmark import (
    BookmarkCreate,
    BookmarkFolderRequest,
    BookmarkListResponse,
    BookmarkResponse,
    BookmarkTagRequest,
    BookmarkUpdate,
)
from .config import (
    EmbeddingConfig,
    EmbeddingConfigResponse,
    EmbeddingConfigUpdateRequest,
    EmbeddingRebuildProgress,
    PreferenceConfig,
    RateLimitConfig,
    ScoreConfig,
    ValidationResult,
    VectorizationStatus,
    VectorizationStatusResponse,
)
from .entry import EntryListResponse, EntryResponse, UpdateEntryStateRequest
from .feed import (
    BatchDeleteSubscriptionsRequest,
    BatchDeleteSubscriptionsResponse,
    CreateVirtualFeedRequest,
    DiscoverFeedRequest,
    FeedResponse,
    SubscriptionListResponse,
    SubscriptionResponse,
    SubscriptionSyncResponse,
    UpdateSubscriptionRequest,
    UpdateVirtualFeedRequest,
    VirtualFeedIngestConfig,
)
from .folder import (
    FolderCreate,
    FolderMove,
    FolderReorder,
    FolderResponse,
    FolderTreeNode,
    FolderTreeResponse,
    FolderUpdate,
)
from .ingest import (
    ContentFormat,
    IngestBatchRequest,
    IngestBatchResponse,
    IngestEntryRequest,
    IngestEntryResponse,
)
from .tag import (
    TagBatchRequest,
    TagCreate,
    TagListResponse,
    TagResponse,
    TagUpdate,
    TagWithCountsResponse,
)
from .user import UserResponse, UserUpdate

__all__ = [
    # API Token
    "APITokenCreate",
    "APITokenCreateResponse",
    "APITokenListResponse",
    "APITokenResponse",
    "APITokenUpdate",
    "TokenScope",
    # Auth
    "LoginRequest",
    "LogoutRequest",
    "RefreshTokenRequest",
    "RegisterRequest",
    "TokenResponse",
    # User
    "UserResponse",
    "UserUpdate",
    # Feed
    "FeedResponse",
    "SubscriptionResponse",
    "SubscriptionListResponse",
    "SubscriptionSyncResponse",
    "DiscoverFeedRequest",
    "UpdateSubscriptionRequest",
    "BatchDeleteSubscriptionsRequest",
    "BatchDeleteSubscriptionsResponse",
    "CreateVirtualFeedRequest",
    "UpdateVirtualFeedRequest",
    "VirtualFeedIngestConfig",
    # Ingest
    "ContentFormat",
    "IngestEntryRequest",
    "IngestBatchRequest",
    "IngestEntryResponse",
    "IngestBatchResponse",
    # Entry
    "EntryResponse",
    "EntryListResponse",
    "UpdateEntryStateRequest",
    # M2: Bookmark
    "BookmarkCreate",
    "BookmarkUpdate",
    "BookmarkResponse",
    "BookmarkListResponse",
    "BookmarkFolderRequest",
    "BookmarkTagRequest",
    # M2: Folder
    "FolderCreate",
    "FolderUpdate",
    "FolderMove",
    "FolderReorder",
    "FolderResponse",
    "FolderTreeNode",
    "FolderTreeResponse",
    # M2: Tag
    "TagCreate",
    "TagUpdate",
    "TagResponse",
    "TagWithCountsResponse",
    "TagListResponse",
    "TagBatchRequest",
    # Config
    "EmbeddingConfig",
    "EmbeddingConfigResponse",
    "EmbeddingConfigUpdateRequest",
    "EmbeddingRebuildProgress",
    "PreferenceConfig",
    "RateLimitConfig",
    "ScoreConfig",
    "ValidationResult",
    "VectorizationStatus",
    "VectorizationStatusResponse",
]
