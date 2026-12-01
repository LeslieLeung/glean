"""Credential scoping and validation for user-configured article requests."""

import re
from collections.abc import Mapping

import httpx

HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
HEADER_VALUE = re.compile(r"[\x20-\x7e]+")
BLOCKED_HEADERS = {
    "connection",
    "content-length",
    "cookie",
    "expect",
    "forwarded",
    "host",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "via",
}
ARTICLE_USER_AGENT = "Mozilla/5.0 (compatible; GleanBot/1.0)"


def http_origin(url: httpx.URL) -> str:
    return str(url.copy_with(path="/", query=None, fragment=None, username=None, password=None))


def validate_request_headers(headers: Mapping[str, str], cookie: str | None) -> None:
    if len(headers) > 16:
        raise ValueError("Use at most 16 custom headers")
    names: set[str] = set()
    for name, value in headers.items():
        lower = name.lower()
        if (
            len(name) > 128
            or not HEADER_NAME.fullmatch(name)
            or lower in BLOCKED_HEADERS
            or lower.startswith(("proxy-", "sec-", "x-forwarded-"))
            or lower in names
        ):
            raise ValueError("Duplicate, invalid or reserved HTTP header name")
        if len(value) > 4096 or not HEADER_VALUE.fullmatch(value):
            raise ValueError(
                "HTTP header values must be printable ASCII and at most 4096 characters"
            )
        names.add(lower)
    if cookie is not None and (len(cookie) > 8192 or not HEADER_VALUE.fullmatch(cookie)):
        raise ValueError("Cookie must be printable ASCII and at most 8192 characters")


async def apply_scoped_headers(
    request: httpx.Request,
    *,
    origin: str,
    headers: Mapping[str, str],
    cookie: str | None,
) -> None:
    # HTTPX copies custom headers when building redirects. Strip them on every hop
    # and reapply only for the explicitly configured origin.
    for name in (*headers, "cookie", "authorization"):
        request.headers.pop(name, None)
    if http_origin(request.url) == origin:
        request.headers.update(headers)
        if cookie:
            request.headers["Cookie"] = cookie
