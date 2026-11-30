"""Private HTTP sidecar that renders articles with Chromium."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from functools import partial
from typing import Self

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from playwright.async_api import Browser, Error, Route, async_playwright
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator

from glean_rss.article_request import (
    ARTICLE_USER_AGENT,
    apply_scoped_headers,
    http_origin,
    validate_request_headers,
)
from glean_rss.safe_http import (
    DEFAULT_MAX_RESPONSE_BYTES,
    SSRFPolicy,
    safe_async_client,
    safe_fetch_bytes,
)

HTML_TYPES = ("text/html", "application/xhtml+xml")
MAX_BROWSER_REQUESTS = 64
BLOCKED_RESOURCE_TYPES = {"image", "media", "font"}
RESPONSE_HEADERS = {"content-type", "content-security-policy", "x-content-type-options"}
RENDER_TIMEOUT_SECONDS = 15


class RenderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(max_length=2000)
    selector: str | None = Field(default=None, max_length=512)
    origin: str | None = Field(default=None, max_length=2048)
    headers: dict[str, SecretStr] = Field(default_factory=dict)
    cookie: SecretStr | None = None

    @model_validator(mode="after")
    def validate_request(self) -> Self:
        try:
            url = httpx.URL(self.url)
            origin = httpx.URL(self.origin) if self.origin else None
        except httpx.InvalidURL:
            raise ValueError("Invalid URL") from None
        if url.scheme not in {"http", "https"} or not url.host or url.userinfo:
            raise ValueError("Expected an HTTP(S) article URL")
        if origin and (
            origin.scheme not in {"http", "https"}
            or not origin.host
            or str(origin) != http_origin(origin)
        ):
            raise ValueError("Invalid credential origin")
        validate_request_headers(
            {name: value.get_secret_value() for name, value in self.headers.items()},
            self.cookie.get_secret_value() if self.cookie else None,
        )
        return self


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[dict[str, object]]:
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            chromium_sandbox=True,
            # All HTTP traffic must go through the validated route handler.
            proxy={"server": "http://127.0.0.1:1", "bypass": "<-loopback>"},
            args=["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        )
        try:
            yield {"browser": browser, "render_slots": asyncio.Semaphore(2)}
        finally:
            await browser.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def browser_response_headers(response: httpx.Response) -> dict[str, str]:
    # The body is already decoded. Preserve the site's browser security policies.
    return {
        key: value
        for key, value in response.headers.items()
        if key in RESPONSE_HEADERS or key.startswith(("access-control-", "cross-origin-"))
    }


async def render_article(browser: Browser, data: RenderRequest) -> tuple[bytes, str]:
    headers = {name: value.get_secret_value() for name, value in data.headers.items()}
    cookie = data.cookie.get_secret_value() if data.cookie else None

    # Operator private-IP exceptions for RSS do not extend to browser subrequests.
    async with (
        safe_async_client(
            policy=SSRFPolicy(),
            timeout=5,
            limits=httpx.Limits(max_keepalive_connections=0),
            headers={"User-Agent": ARTICLE_USER_AGENT},
            event_hooks={
                "request": [
                    partial(
                        apply_scoped_headers,
                        origin=data.origin or "",
                        headers=headers,
                        cookie=cookie,
                    )
                ]
            },
        ) as navigation_client,
        safe_async_client(
            policy=SSRFPolicy(),
            timeout=4,
            follow_redirects=False,
            limits=httpx.Limits(max_keepalive_connections=0),
            headers={"User-Agent": ARTICLE_USER_AGENT},
        ) as resource_client,
    ):
        body, response = await safe_fetch_bytes(
            navigation_client, data.url, allowed_content_types=HTML_TYPES
        )
        final_url = response.url.copy_with(fragment=None)
        final_origin = http_origin(final_url)
        browser_context = await browser.new_context(service_workers="block", accept_downloads=False)
        try:
            request_count = 0

            async def route_request(route: Route) -> None:
                nonlocal request_count
                request = route.request
                if (
                    request.method != "GET"
                    or request.resource_type in BLOCKED_RESOURCE_TYPES
                    or request_count >= MAX_BROWSER_REQUESTS
                ):
                    await route.abort()
                    return
                request_count += 1
                try:
                    url = httpx.URL(request.url)
                    if url.scheme not in {"http", "https"} or url.userinfo:
                        await route.abort()
                        return
                    if request.is_navigation_request():
                        if url != final_url:
                            await route.abort()
                            return
                        raw, upstream = body, response
                    else:
                        # Do not follow an upstream redirect under the browser's original origin.
                        request_headers = {
                            key: value
                            for key, value in request.headers.items()
                            if key in {"accept", "origin", "referer"}
                        }
                        if http_origin(url) == final_origin == data.origin:
                            request_headers.update(headers)
                            if cookie:
                                request_headers["Cookie"] = cookie
                        raw, upstream = await safe_fetch_bytes(
                            resource_client,
                            str(url),
                            max_bytes=1024 * 1024,
                            headers=request_headers,
                        )
                    await route.fulfill(
                        status=upstream.status_code,
                        headers=browser_response_headers(upstream),
                        body=raw,
                    )
                except (httpx.HTTPError, httpx.InvalidURL, ValueError):
                    await route.abort()

            await browser_context.route("**/*", route_request)
            await browser_context.route_web_socket("**/*", lambda socket: socket.close())
            page = await browser_context.new_page()
            await page.goto(str(final_url), wait_until="domcontentloaded", timeout=8000)
            with suppress(Error):
                await page.wait_for_load_state("networkidle", timeout=3000)
            if data.selector:
                # The worker applies the selector to the final HTML using Soup Sieve.
                with suppress(Error):
                    await page.locator(f"css={data.selector}").first.wait_for(
                        state="attached", timeout=3000
                    )
            html = await page.evaluate(
                """limit => {
                    const html = document.documentElement.outerHTML;
                    return html.length <= limit ? html : null;
                }""",
                DEFAULT_MAX_RESPONSE_BYTES,
            )
            if (
                not isinstance(html, str)
                or len(raw_html := html.encode()) > DEFAULT_MAX_RESPONSE_BYTES
            ):
                raise ValueError("Rendered HTML exceeded the byte limit")
            return raw_html, str(page.url)
        finally:
            await browser_context.close()


@app.post("/render", response_class=Response)
async def render(request: Request, data: RenderRequest) -> Response:
    try:
        async with asyncio.timeout(RENDER_TIMEOUT_SECONDS), request.state.render_slots:
            html, url = await render_article(request.state.browser, data)
    except (TimeoutError, Error, httpx.HTTPError, httpx.InvalidURL, ValueError):
        raise HTTPException(status_code=502, detail="Article rendering failed") from None
    return Response(html, media_type="text/html", headers={"X-Glean-Article-URL": url})


@app.exception_handler(RequestValidationError)
async def validation_error(_request: Request, _exc: RequestValidationError) -> Response:
    return Response("Invalid render request", status_code=422)
