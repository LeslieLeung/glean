"""Pluggable webpage content fetchers and routing utilities."""

from .base import DEFAULT_PAGE_USER_AGENT, ContentFetcher, FetchedPage, FetchOptions
from .html_metadata import extract_html_metadata, is_js_disabled_shell, normalize_text
from .router import ContentFetchRouter, default_content_router, fetch_page_content
from .standard import StandardWebFetcher
from .x_oembed import XOEmbedFetcher

__all__ = [
    "DEFAULT_PAGE_USER_AGENT",
    "ContentFetcher",
    "ContentFetchRouter",
    "FetchedPage",
    "FetchOptions",
    "StandardWebFetcher",
    "XOEmbedFetcher",
    "default_content_router",
    "extract_html_metadata",
    "fetch_page_content",
    "is_js_disabled_shell",
    "normalize_text",
]
