"""
Database models package.

This module exports all SQLAlchemy models for the Glean application.
"""

from .admin import AdminRole, AdminUser, SystemConfig
from .api_token import (
    ALL_API_TOKEN_SCOPES,
    DEFAULT_API_TOKEN_SCOPES,
    APIToken,
    APITokenScope,
)
from .base import Base, TimestampMixin
from .bookmark import Bookmark
from .bookmark_knowledge import BookmarkAnnotation, BookmarkNote
from .entry import Entry
from .entry_embedding import EntryEmbedding
from .feed import (
    VIRTUAL_FEED_URL_PREFIX,
    Feed,
    FeedSourceType,
    FeedStatus,
    classification_opted_out_feed_ids_stmt,
    embedding_opted_out_feed_ids_stmt,
    virtual_feed_url,
)
from .folder import Folder, FolderType
from .junction import BookmarkFolder, BookmarkTag, UserEntryTag
from .reader_recommendation import ReaderRecommendation, ReaderSmartScan
from .subscription import Subscription
from .subscription_entry_content import SubscriptionEntryContent
from .tag import Tag
from .user import User
from .user_auth_provider import UserAuthProvider
from .user_entry import UserEntry
from .user_preference_stats import UserPreferenceStats
from .user_preference_vector import UserPreferenceVector
from .vector_cleanup_pending import VectorCleanupPending
from .vector_store_metadata import VectorStoreMetadata

__all__ = [
    "Base",
    "TimestampMixin",
    "User",
    "UserAuthProvider",
    "Feed",
    "FeedSourceType",
    "FeedStatus",
    "VIRTUAL_FEED_URL_PREFIX",
    "virtual_feed_url",
    "classification_opted_out_feed_ids_stmt",
    "embedding_opted_out_feed_ids_stmt",
    "Entry",
    "EntryEmbedding",
    "Subscription",
    "SubscriptionEntryContent",
    "UserEntry",
    "AdminUser",
    "AdminRole",
    "SystemConfig",
    # M2 models
    "Folder",
    "FolderType",
    "Tag",
    "Bookmark",
    "BookmarkAnnotation",
    "BookmarkNote",
    "BookmarkFolder",
    "BookmarkTag",
    "UserEntryTag",
    # M3 models
    "UserPreferenceStats",
    "UserPreferenceVector",
    "VectorStoreMetadata",
    "VectorCleanupPending",
    # MCP models
    "APIToken",
    "APITokenScope",
    "ALL_API_TOKEN_SCOPES",
    "DEFAULT_API_TOKEN_SCOPES",
    "ReaderRecommendation",
    "ReaderSmartScan",
]
