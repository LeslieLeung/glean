"""
API router modules.

This package contains all API route handlers organized by domain.
"""

from . import (
    admin,
    api_docs,
    api_tokens,
    auth,
    bookmarks,
    entries,
    extension,
    feeds,
    folders,
    ingest,
    preference,
    system,
    tags,
)

__all__ = [
    "auth",
    "feeds",
    "entries",
    "admin",
    # M2 routers
    "folders",
    "tags",
    "bookmarks",
    # M3 routers
    "preference",
    "system",
    "api_docs",
    "api_tokens",
    "extension",
    "ingest",
]
