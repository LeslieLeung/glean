"""Shared interfaces and data types for pluggable webpage content fetchers."""

from dataclasses import dataclass
from typing import Protocol

# Default browser User-Agent used for general webpage metadata fetching.
DEFAULT_PAGE_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)


@dataclass(frozen=True)
class FetchedPage:
    """Normalized webpage metadata and sanitized reading content."""

    url: str
    title: str | None = None
    excerpt: str | None = None
    content: str | None = None
    source: str = "http"


@dataclass(frozen=True)
class FetchOptions:
    """Runtime options forwarded through the content fetch router."""

    firecrawl_url: str | None = None
    firecrawl_token: str | None = None
    renderer_url: str | None = None
    language: str | None = None
    user_agent: str | None = None
    allow_firecrawl: bool = True
    allow_renderer: bool = True


class ContentFetcher(Protocol):
    """Strategy interface implemented by site-specific and fallback fetchers."""

    name: str

    def supports(self, url: str) -> bool:
        """Return whether this fetcher handles the given URL."""
        ...

    async def fetch(self, url: str, options: FetchOptions) -> FetchedPage | None:
        """Fetch page metadata and content, or return None to allow fallback."""
        ...
