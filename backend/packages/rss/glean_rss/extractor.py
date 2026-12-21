"""
Full-text content extractor.

Uses readability-lxml (Mozilla's Readability algorithm) to extract main content from web pages.
"""

import asyncio
from collections.abc import Mapping
from functools import partial
from typing import cast
from urllib.parse import unquote, urljoin

import httpx
from bs4 import BeautifulSoup
from bs4.element import NavigableString, Tag
from readability import Document

from .article_request import ARTICLE_USER_AGENT, apply_scoped_headers
from .safe_http import (
    DEFAULT_MAX_RESPONSE_BYTES,
    read_response_bytes,
    safe_async_client,
    safe_fetch_bytes,
)
from .sanitizer import sanitize_html, sanitize_url

# Minimum content length threshold for successful extraction.
# 100 characters is chosen as a reasonable minimum to avoid storing
# snippets from failed extractions while still capturing short-form content.
MIN_CONTENT_LENGTH = 100


def _resolve_article_url(value: str, base_url: str, *, image: bool = False) -> str | None:
    if not value.strip():
        return None
    try:
        return sanitize_url(
            urljoin(base_url, value), allow_mailto=not image, allow_data_image=image
        )
    except ValueError:
        return None


def _resolve_article_urls(soup: BeautifulSoup, base_url: str) -> None:
    ids = {value for node in soup.select("[id]") if isinstance(value := node.get("id"), str)}
    for link in soup.select("a[href]"):
        value = str(link["href"]).strip()
        if value.startswith("#") and unquote(value[1:]) in ids:
            continue
        link["href"] = _resolve_article_url(value, base_url) or ""

    for node in soup.select("img, picture source"):
        if node.name == "img":
            src = _resolve_article_url(str(node.get("src", "")), base_url, image=True)
            lazy_sources: list[str] = []
            for attr in ("data-src", "data-original", "data-lazy-src"):
                value = node.get(attr)
                if isinstance(value, str):
                    lazy_src = _resolve_article_url(value, base_url, image=True)
                    node[attr] = lazy_src or ""
                    if lazy_src:
                        lazy_sources.append(lazy_src)
            if lazy_sources and (
                not src or src.startswith("data:") or "placeholder" in src.lower()
            ):
                src = lazy_sources[0]
            node["src"] = src or ""

        srcset = node.get("srcset") or node.get("data-srcset")
        if not isinstance(srcset, str):
            continue
        candidates: list[str] = []
        for candidate in srcset.split(","):
            parts = candidate.split()
            if parts and (url := _resolve_article_url(parts[0], base_url, image=True)):
                candidates.append(" ".join([url, *parts[1:]]))
        node["srcset"] = ", ".join(candidates)


def _convert_backticks_to_code(soup: BeautifulSoup) -> None:
    """
    Convert backtick-wrapped text to <code> tags using proper HTML parsing.

    This function finds all text nodes containing backticks and converts them
    to alternating text and <code> elements. BeautifulSoup handles HTML entity
    escaping automatically when setting tag.string.

    Args:
        soup: BeautifulSoup object to process in-place.
    """
    # Find all text nodes (NavigableString) in the document
    # Collect them first to avoid modifying during iteration
    text_nodes = list(soup.find_all(string=True))

    for element in text_nodes:
        # Skip if parent is already code/pre/script/style
        if element.parent and element.parent.name in ["code", "pre", "script", "style"]:
            continue

        text = str(element)
        if "`" not in text:
            continue

        # Split on backticks and create alternating text/<code> nodes
        parts = text.split("`")
        if len(parts) <= 1:
            continue

        # Create fragment with alternating text and <code> elements
        fragment: list[NavigableString | Tag] = []
        for i, part in enumerate(parts):
            if i % 2 == 0:
                # Even indices: plain text
                if part:
                    fragment.append(NavigableString(part))
            else:
                # Odd indices: code content
                # BeautifulSoup automatically escapes HTML entities when setting .string
                code_tag = soup.new_tag("code")
                code_tag.string = part
                fragment.append(code_tag)

        # Replace original text node with fragment
        if fragment:
            element.replace_with(*fragment)


async def postprocess_html(html: str, base_url: str | None = None) -> str:
    """
    Post-process extracted HTML to fix common issues.

    - Converts relative URLs to absolute URLs for images and links
    - Converts backtick-wrapped text to <code> tags

    Runs CPU-intensive BeautifulSoup parsing in a thread pool to avoid
    blocking the event loop.

    Args:
        html: Extracted HTML content.
        base_url: Base URL for resolving relative paths.

    Returns:
        Processed HTML content.
    """

    # Parse HTML and sanitize in thread pool (CPU-intensive operation)
    def _process() -> str:
        soup = BeautifulSoup(html, "html.parser")

        if base_url:
            _resolve_article_urls(soup, base_url)

        # Convert backtick-wrapped text to <code> tags using proper HTML parsing
        _convert_backticks_to_code(soup)

        return sanitize_html(str(soup)) or ""

    return await asyncio.to_thread(_process)


async def extract_fulltext(html: str, url: str | None = None) -> str | None:
    """
    Extract main content from HTML using Mozilla's Readability algorithm.

    Args:
        html: Raw HTML content.
        url: Optional URL for better extraction context.

    Returns:
        Extracted HTML content or None if extraction fails.
    """
    try:

        def _extract() -> str:
            doc = Document(html, url=url)
            return cast(str, doc.summary())

        content = await asyncio.to_thread(_extract)
        # Return None if content is too short (likely extraction failure)
        if content and len(content) > MIN_CONTENT_LENGTH:
            # Post-process to fix URLs, formatting, and sanitize HTML
            return await postprocess_html(content, base_url=url)
        return None
    except Exception:
        return None


async def _extract_selected_html(html: str, url: str, selector: str) -> str | None:
    def _select() -> str:
        node = BeautifulSoup(html, "html.parser").select_one(selector)
        return str(node) if node else ""

    selected = await asyncio.to_thread(_select)
    if not selected:
        return None
    sanitized = await postprocess_html(selected, base_url=url)

    def _has_content() -> bool:
        node = BeautifulSoup(sanitized, "html.parser")
        return bool(node.get_text(strip=True) or node.find(["img", "video", "audio"]))

    return sanitized if await asyncio.to_thread(_has_content) else None


async def _render_article(
    renderer_url: str,
    url: str,
    selector: str | None,
    origin: str | None,
    headers: Mapping[str, str],
    cookie: str | None,
) -> tuple[str, str]:
    # The endpoint is operator configuration. Only the render target comes from RSS.
    async with (
        asyncio.timeout(17),
        httpx.AsyncClient(timeout=16, trust_env=False) as client,
        client.stream(
            "POST",
            f"{renderer_url.rstrip('/')}/render",
            json={
                "url": url,
                "selector": selector,
                "origin": origin,
                "headers": dict(headers),
                "cookie": cookie,
            },
        ) as response,
    ):
        response.raise_for_status()
        body = await read_response_bytes(response, max_bytes=DEFAULT_MAX_RESPONSE_BYTES)
        return body.decode("utf-8"), response.headers["X-Glean-Article-URL"]


async def render_article_html(
    renderer_url: str,
    url: str,
    *,
    selector: str | None = None,
    origin: str | None = None,
    headers: Mapping[str, str] | None = None,
    cookie: str | None = None,
) -> tuple[str, str]:
    """Render an article URL using the configured headless renderer sidecar."""
    return await _render_article(
        renderer_url,
        url,
        selector,
        origin,
        headers or {},
        cookie,
    )


async def fetch_and_extract_fulltext(
    url: str,
    *,
    selector: str | None = None,
    request_origin: str | None = None,
    headers: Mapping[str, str] | None = None,
    cookie: str | None = None,
    renderer_url: str | None = None,
) -> str | None:
    """Fetch an article and return sanitized content, or None on failure."""
    custom_headers = headers or {}
    hooks = (
        {
            "request": [
                partial(
                    apply_scoped_headers,
                    origin=request_origin,
                    headers=custom_headers,
                    cookie=cookie,
                )
            ]
        }
        if request_origin
        else None
    )

    async def extract(html: str, final_url: str) -> str | None:
        if selector:
            return await _extract_selected_html(html, final_url, selector)
        return await extract_fulltext(html, url=final_url)

    if renderer_url:
        try:
            html, final_url = await _render_article(
                renderer_url, url, selector, request_origin, custom_headers, cookie
            )
            if content := await extract(html, final_url):
                return content
        except Exception:
            # The HTTP path can still recover content when the renderer fails.
            pass

    try:
        async with (
            asyncio.timeout(30),
            safe_async_client(
                timeout=30,
                headers={"User-Agent": ARTICLE_USER_AGENT},
                event_hooks=hooks,
                limits=httpx.Limits(max_keepalive_connections=0),
            ) as client,
        ):
            body, response = await safe_fetch_bytes(
                client, url, allowed_content_types=("text/html", "application/xhtml+xml")
            )
            html = body.decode(response.encoding or "utf-8", errors="replace")
            return await extract(html, str(response.url))
    except Exception:
        return None
