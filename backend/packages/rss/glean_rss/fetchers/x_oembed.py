"""X / Twitter status fetcher backed by the public oEmbed endpoint."""

import asyncio
import json
import logging
import re
from typing import cast
from urllib.parse import urlencode, urlsplit

import httpx
from bs4 import BeautifulSoup

from ..extractor import postprocess_html
from ..safe_http import safe_async_client, safe_fetch_bytes
from ..sanitizer import sanitize_url
from .base import DEFAULT_PAGE_USER_AGENT, FetchedPage, FetchOptions
from .html_metadata import normalize_text

logger = logging.getLogger(__name__)

_OEMBED_ENDPOINT = "https://publish.x.com/oembed"
_MAX_OEMBED_BYTES = 1024 * 1024  # 1 MiB
_SNIPPET_LIMIT = 120
_SUPPORTED_HOSTS: frozenset[str] = frozenset(
    {
        "x.com",
        "www.x.com",
        "mobile.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
    }
)
_STATUS_PATH_RE = re.compile(
    r"^/([A-Za-z0-9_]{1,30}|i(?:/web)?)/status(?:es)?/(\d+)(?:/.*)?$",
    re.IGNORECASE,
)


def _canonical_status_url(url: str) -> str | None:
    try:
        parsed = urlsplit(url.strip())
    except ValueError:
        return None
    if parsed.scheme.lower() not in {"http", "https"}:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    hostname = (parsed.hostname or "").rstrip(".").lower()
    if hostname not in _SUPPORTED_HOSTS:
        return None
    match = _STATUS_PATH_RE.match(parsed.path)
    if not match:
        return None
    user_segment = match.group(1)
    if user_segment.lower() in {"i", "i/web"}:
        user_segment = "i"
    tweet_id = match.group(2)
    return f"https://x.com/{user_segment}/status/{tweet_id}"


def _truncate_snippet(text: str, limit: int = _SNIPPET_LIMIT) -> str:
    if len(text) <= limit:
        return text
    window = text[:limit]
    last_space = window.rfind(" ")
    if last_space >= int(limit * 0.6):
        window = window[:last_space]
    return window.rstrip() + "…"


def _extract_tweet_text(sanitized_html: str) -> tuple[bool, str | None]:
    soup = BeautifulSoup(sanitized_html, "html.parser")
    blockquote = soup.find("blockquote")
    if blockquote is None:
        return False, None
    paragraphs = [p.get_text(" ", strip=True) for p in blockquote.find_all("p")]
    tweet_text = normalize_text(" ".join(p for p in paragraphs if p))
    return True, tweet_text


class XOEmbedFetcher:
    """Fetch public X / Twitter status posts via publish.x.com oEmbed."""

    name = "x_oembed"

    def supports(self, url: str) -> bool:
        """Match only public X/Twitter status URLs (not profiles or homepages)."""
        return _canonical_status_url(url) is not None

    async def fetch(self, url: str, options: FetchOptions) -> FetchedPage | None:
        """Fetch oEmbed payload and normalize into a FetchedPage, or return None."""
        canonical_url = _canonical_status_url(url)
        if canonical_url is None:
            return None

        query = urlencode({"url": canonical_url, "omit_script": "true"})
        oembed_url = f"{_OEMBED_ENDPOINT}?{query}"
        headers = {"User-Agent": options.user_agent or DEFAULT_PAGE_USER_AGENT}

        try:
            async with safe_async_client(
                timeout=15.0,
                follow_redirects=True,
                headers=headers,
                limits=httpx.Limits(max_keepalive_connections=0),
            ) as client:
                body_bytes, _response = await safe_fetch_bytes(
                    client,
                    oembed_url,
                    max_bytes=_MAX_OEMBED_BYTES,
                    allowed_content_types=("application/json",),
                )
            payload = json.loads(body_bytes.decode("utf-8", errors="replace"))
        except (TimeoutError, httpx.HTTPError, ValueError) as exc:
            logger.debug("X oEmbed fetch failed for %s: %s", canonical_url, exc)
            return None

        if not isinstance(payload, dict):
            return None
        data = cast(dict[str, object], payload)
        raw_html = data.get("html")
        if not isinstance(raw_html, str) or not raw_html.strip():
            return None

        raw_url = data.get("url")
        resolved_url = (
            sanitize_url(raw_url) if isinstance(raw_url, str) else None
        ) or canonical_url
        sanitized_html = await postprocess_html(raw_html, base_url=resolved_url)
        has_blockquote, tweet_text = await asyncio.to_thread(_extract_tweet_text, sanitized_html)
        if not has_blockquote:
            return None

        raw_author = data.get("author_name")
        author_name = normalize_text(raw_author) if isinstance(raw_author, str) else None

        if author_name and tweet_text:
            snippet = _truncate_snippet(tweet_text)
            title = f'{author_name} on X: "{snippet}"'[:500]
        elif author_name:
            title = f"{author_name} on X"[:500]
        elif tweet_text:
            snippet = _truncate_snippet(tweet_text)
            title = f'Post on X: "{snippet}"'[:500]
        else:
            return None

        return FetchedPage(
            url=resolved_url,
            title=title,
            excerpt=tweet_text,
            content=sanitized_html,
            source=self.name,
        )
