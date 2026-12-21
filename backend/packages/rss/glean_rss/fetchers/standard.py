"""Standard webpage fetcher: Firecrawl Local -> headless renderer -> static HTTP."""

import asyncio
import logging

import httpx

from ..extractor import extract_fulltext, render_article_html
from ..firecrawl import fetch_firecrawl_page
from ..safe_http import (
    DEFAULT_MAX_RESPONSE_BYTES,
    InvalidContentTypeError,
    safe_async_client,
    safe_fetch_bytes,
)
from .base import DEFAULT_PAGE_USER_AGENT, FetchedPage, FetchOptions
from .html_metadata import extract_html_metadata, is_js_disabled_shell

logger = logging.getLogger(__name__)

_HTML_CONTENT_TYPES = ("text/html", "application/xhtml+xml")


class StandardWebFetcher:
    """Default fallback fetcher combining Firecrawl Local, renderer, and static HTTP."""

    name = "standard"

    def supports(self, url: str) -> bool:
        """Accept all URLs as the fallback strategy."""
        return True

    async def fetch(self, url: str, options: FetchOptions) -> FetchedPage | None:
        """Fetch page metadata and content through the standard fallback chain."""
        if options.allow_firecrawl and options.firecrawl_url:
            firecrawl_page = await fetch_firecrawl_page(
                url,
                options.firecrawl_url,
                token=options.firecrawl_token,
                language=options.language,
            )
            if firecrawl_page is not None:
                return firecrawl_page

        renderer_metadata_fallback: FetchedPage | None = None
        if options.allow_renderer and options.renderer_url:
            try:
                rendered_html, rendered_url = await render_article_html(options.renderer_url, url)
                title, excerpt = await asyncio.to_thread(extract_html_metadata, rendered_html)
                content = await extract_fulltext(rendered_html, url=rendered_url)
                if not is_js_disabled_shell(
                    url=rendered_url,
                    title=title,
                    content=content,
                    html_content=rendered_html,
                ):
                    if content is not None:
                        return FetchedPage(
                            url=rendered_url,
                            title=title,
                            excerpt=excerpt,
                            content=content,
                            source="renderer",
                        )
                    if title is not None or excerpt is not None:
                        renderer_metadata_fallback = FetchedPage(
                            url=rendered_url,
                            title=title,
                            excerpt=excerpt,
                            content=None,
                            source="renderer",
                        )
            except Exception as exc:
                logger.debug("Article renderer failed for %s: %s", url, exc)

        headers = {"User-Agent": options.user_agent or DEFAULT_PAGE_USER_AGENT}
        try:
            async with (
                asyncio.timeout(30),
                safe_async_client(
                    timeout=30.0,
                    follow_redirects=True,
                    headers=headers,
                    limits=httpx.Limits(max_keepalive_connections=0),
                ) as client,
            ):
                body_bytes, response = await safe_fetch_bytes(
                    client,
                    url,
                    max_bytes=DEFAULT_MAX_RESPONSE_BYTES,
                    allowed_content_types=_HTML_CONTENT_TYPES,
                )
        except InvalidContentTypeError as err:
            logger.warning("Non-HTML content type for %s: %s", url, err)
            return None
        except Exception as exc:
            logger.warning("Static HTTP fetch failed for %s: %s", url, exc)
            return renderer_metadata_fallback

        html_content = body_bytes.decode(response.encoding or "utf-8", errors="replace")
        final_url = str(response.url)
        title, excerpt = await asyncio.to_thread(extract_html_metadata, html_content)
        content = await extract_fulltext(html_content, url=final_url)
        if is_js_disabled_shell(
            url=final_url,
            title=title,
            content=content,
            html_content=html_content,
        ):
            logger.warning("Rejected JavaScript-disabled shell page for %s", final_url)
            return None

        return FetchedPage(
            url=final_url,
            title=title,
            excerpt=excerpt,
            content=content,
            source="http",
        )
