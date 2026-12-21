"""HTML metadata extraction and JS-disabled shell detection helpers."""

import html
from collections.abc import Mapping
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

_X_SHELL_HOSTS: frozenset[str] = frozenset({"x.com", "twitter.com"})


def normalize_text(value: str | None) -> str | None:
    """Unescape HTML entities and collapse runs of whitespace."""
    if not value:
        return None
    normalized = " ".join(html.unescape(value).split())
    return normalized or None


def _is_x_host(url: str) -> bool:
    try:
        hostname = (urlsplit(url).hostname or "").rstrip(".").lower()
    except ValueError:
        return False
    return any(hostname == host or hostname.endswith(f".{host}") for host in _X_SHELL_HOSTS)


def _attr_str(attrs: Mapping[str, object], name: str) -> str | None:
    for key, raw_value in attrs.items():
        if key.lower() == name and isinstance(raw_value, str):
            return raw_value
    return None


def extract_html_metadata(html_content: str) -> tuple[str | None, str | None]:
    """Extract normalized title and description metadata from raw HTML."""
    soup = BeautifulSoup(html_content, "html.parser")

    title: str | None = None
    title_tag = soup.find("title")
    if title_tag is not None:
        title = normalize_text(title_tag.get_text(" ", strip=True))

    meta_by_property: dict[str, str] = {}
    meta_by_name: dict[str, str] = {}
    for tag in soup.find_all("meta"):
        raw_content = _attr_str(tag.attrs, "content")
        normalized_content = normalize_text(raw_content)
        if not normalized_content:
            continue
        prop = _attr_str(tag.attrs, "property")
        if prop:
            meta_by_property.setdefault(prop.strip().lower(), normalized_content)
        name = _attr_str(tag.attrs, "name")
        if name:
            meta_by_name.setdefault(name.strip().lower(), normalized_content)

    if not title:
        title = (
            meta_by_property.get("og:title")
            or meta_by_name.get("twitter:title")
            or meta_by_name.get("title")
        )

    description = (
        meta_by_name.get("description")
        or meta_by_property.get("og:description")
        or meta_by_name.get("twitter:description")
    )

    return title, description


def _plain_text(markup: str, *, strip_active: bool = False) -> str:
    soup = BeautifulSoup(markup, "html.parser")
    if strip_active:
        for tag in soup.find_all(["script", "style"]):
            tag.decompose()
    return " ".join(soup.get_text(" ", strip=True).split()).lower()


def is_js_disabled_shell(
    *,
    url: str,
    title: str | None,
    content: str | None,
    html_content: str | None = None,
) -> bool:
    """Detect unmistakable JavaScript-required placeholder shells.

    Kept conservative so longer legitimate articles that mention JavaScript
    being disabled are never discarded.
    """
    if content:
        text = _plain_text(content)
    elif html_content:
        text = _plain_text(html_content, strip_active=True)
    else:
        return False

    if not text:
        return False

    normalized_title = (title or "").strip().lower()
    if (
        _is_x_host(url)
        and len(text) <= 1000
        and (not normalized_title or normalized_title in {"x", "twitter"})
        and (
            "javascript is not available" in text
            or "javascript is disabled in this browser" in text
        )
    ):
        return True

    if len(text) <= 600:
        if "javascript is not available" in text and (
            "javascript is disabled" in text or "enable javascript" in text
        ):
            return True
        if "you need to enable javascript to run this app" in text:
            return True
        if "please enable javascript" in text and "supported browser" in text:
            return True

    return False
