"""Router dispatching URLs to site-specific fetchers with standard fallback."""

import logging
from collections.abc import Sequence

from ..safe_http import SSRFBlockedError, default_ssrf_policy, validate_url_sync
from .base import ContentFetcher, FetchedPage, FetchOptions
from .standard import StandardWebFetcher
from .x_oembed import XOEmbedFetcher

logger = logging.getLogger(__name__)


class ContentFetchRouter:
    """Validate URLs against SSRF policy, try matching site fetchers, then fall back."""

    def __init__(
        self,
        site_fetchers: Sequence[ContentFetcher],
        fallback: ContentFetcher,
    ) -> None:
        self._site_fetchers = tuple(site_fetchers)
        self._fallback = fallback

    async def fetch(self, url: str, options: FetchOptions | None = None) -> FetchedPage | None:
        """Fetch page content via the first succeeding matching fetcher or fallback."""
        try:
            validate_url_sync(url, default_ssrf_policy())
        except (SSRFBlockedError, ValueError) as exc:
            logger.warning("Rejected URL before content fetch: %s (%s)", url, exc)
            return None

        effective_options = options if options is not None else FetchOptions()
        for fetcher in self._site_fetchers:
            if not fetcher.supports(url):
                continue
            try:
                result = await fetcher.fetch(url, effective_options)
            except Exception as exc:
                logger.warning(
                    "Site fetcher '%s' failed for %s: %s",
                    fetcher.name,
                    url,
                    exc,
                )
                continue
            if result is not None:
                return result

        return await self._fallback.fetch(url, effective_options)


def default_content_router() -> ContentFetchRouter:
    """Build the default router with site-specific strategies and standard fallback."""
    return ContentFetchRouter(
        site_fetchers=(XOEmbedFetcher(),),
        fallback=StandardWebFetcher(),
    )


async def fetch_page_content(
    url: str,
    options: FetchOptions | None = None,
    *,
    router: ContentFetchRouter | None = None,
) -> FetchedPage | None:
    """Fetch normalized metadata and content for a public webpage URL."""
    active_router = router if router is not None else default_content_router()
    return await active_router.fetch(url, options)
