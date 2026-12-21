"""Fetch public article HTML from the local Firecrawl service."""

import asyncio
import json
import re
from typing import cast

import httpx
from bs4 import BeautifulSoup

from .extractor import MIN_CONTENT_LENGTH, postprocess_html
from .fetchers.base import FetchedPage
from .fetchers.html_metadata import is_js_disabled_shell, normalize_text
from .safe_http import (
    DEFAULT_MAX_RESPONSE_BYTES,
    SSRFPolicy,
    read_response_bytes,
    validate_url_sync,
)

CHROME_SELECTORS = (
    "nav",
    "footer",
    "aside",
    "[role=navigation]",
    "[role=complementary]",
    "[role=contentinfo]",
    "[hidden]",
    "#comments",
    "#respond",
    ".comment-list",
    ".comment__list",
    ".comment__footer__wrapper",
    ".comments-area",
    ".related-posts",
    ".app_toolbar",
    ".footer-icon-bar",
    "[role=dialog]",
)
_LANGUAGE = re.compile(r"[a-zA-Z]{2,8}(?:[-_][a-zA-Z0-9]{1,8}){0,2}")


def _public_url(url: str) -> bool:
    try:
        validate_url_sync(url, SSRFPolicy())
        return len(url) <= 2000 and not httpx.URL(url).userinfo
    except (ValueError, httpx.HTTPError, httpx.InvalidURL):
        return False


def _reading_content(html: str | None) -> tuple[str, set[str]]:
    document = BeautifulSoup(html or "", "html.parser")
    text = re.sub(r"\s+", "", document.get_text(" ", strip=True))
    images = {
        str(image["src"])
        for image in document.select("img[src]")
        if str(image["src"]).startswith(("http://", "https://"))
    }
    return text, images


def improves_article(candidate: str, current: str | None) -> bool:
    """Keep existing text and media when an extraction is smaller or only a teaser."""
    new_text, new_images = _reading_content(candidate)
    old_text, old_images = _reading_content(current)
    if not old_text and not old_images:
        return bool(new_text or new_images)
    if new_text == old_text:
        return old_images < new_images
    if old_text and old_text in new_text:
        return len(new_text) > len(old_text) or bool(new_images - old_images)
    return len(new_text) >= len(old_text) + max(50, len(old_text) // 5)


async def fetch_firecrawl_page(
    url: str, service_url: str, *, token: str | None = None, language: str | None = None
) -> FetchedPage | None:
    """Return normalized metadata and locally extracted HTML, or let the caller fall back."""
    if not _public_url(url):
        return None
    locale = language.replace("_", "-") if language and _LANGUAGE.fullmatch(language) else "*"
    try:
        async with (
            asyncio.timeout(17),
            httpx.AsyncClient(timeout=httpx.Timeout(16, connect=2), trust_env=False) as client,
            client.stream(
                "POST",
                f"{service_url.rstrip('/')}/v2/scrape",
                headers={"Authorization": f"Bearer {token}"} if token else None,
                json={
                    "url": url,
                    "formats": ["html", "markdown"],
                    "onlyMainContent": True,
                    "excludeTags": CHROME_SELECTORS,
                    "timeout": 12000,
                    "headers": {"Accept-Language": locale},
                },
            ) as response,
        ):
            response.raise_for_status()
            payload = json.loads(
                await read_response_bytes(response, max_bytes=DEFAULT_MAX_RESPONSE_BYTES)
            )
        if not isinstance(payload, dict):
            return None
        response_data = cast(dict[str, object], payload)
        if response_data.get("success") is not True:
            return None
        data = response_data.get("data")
        if not isinstance(data, dict):
            return None
        page = cast(dict[str, object], data)
        raw_metadata = page.get("metadata")
        body = page.get("html")
        if (
            page.get("source") != "local"
            or page.get("blocked")
            or not isinstance(body, str)
            or not isinstance(raw_metadata, dict)
        ):
            return None
        metadata = cast(dict[str, object], raw_metadata)
        final_url = metadata.get("url")
        status = metadata.get("statusCode")
        mime = metadata.get("contentType")
        if (
            not isinstance(final_url, str)
            or not _public_url(final_url)
            or not isinstance(status, int)
            or not 200 <= status < 300
            or not isinstance(mime, str)
            or mime.split(";", 1)[0].strip().lower() not in ("text/html", "application/xhtml+xml")
        ):
            return None
        html = await postprocess_html(body, base_url=final_url)
        text, images = await asyncio.to_thread(_reading_content, html)
        if len(text) < MIN_CONTENT_LENGTH and not images:
            return None
        raw_title = metadata.get("title") or metadata.get("ogTitle")
        raw_excerpt = metadata.get("description") or metadata.get("ogDescription")
        title = normalize_text(raw_title) if isinstance(raw_title, str) else None
        excerpt = normalize_text(raw_excerpt) if isinstance(raw_excerpt, str) else None
        if is_js_disabled_shell(url=final_url, title=title, content=html):
            return None
        return FetchedPage(
            url=final_url,
            title=title,
            excerpt=excerpt,
            content=html,
            source="firecrawl",
        )
    except (TimeoutError, httpx.HTTPError, ValueError):
        return None


async def fetch_firecrawl_article(
    url: str, service_url: str, *, token: str | None = None, language: str | None = None
) -> str | None:
    """Return sanitized locally extracted HTML, or let the caller use its fallback."""
    page = await fetch_firecrawl_page(url, service_url, token=token, language=language)
    return page.content if page else None
