"""Tests for HTML metadata extraction, JS shell detection, X oEmbed, standard fetcher, and router."""

from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from glean_rss.fetchers import (
    ContentFetchRouter,
    FetchedPage,
    FetchOptions,
    StandardWebFetcher,
    XOEmbedFetcher,
    extract_html_metadata,
    is_js_disabled_shell,
)

LONG_ARTICLE = "This is a legitimate full article body about web standards and reading tools. " * 4

X_JS_SHELL_HTML = """
<!doctype html>
<html lang="en">
<head><title>X</title></head>
<body>
  <div class="errorContainer" dir="ltr" lang="en">
    <h1>JavaScript is not available.</h1>
    <p>
      We’ve detected that JavaScript is disabled in this browser. Please
      enable JavaScript or switch to a supported browser to continue using
      x.com. You can see a list of supported browsers in our Help Center.
    </p>
    <p class="errorButton">
      <a href="https://help.x.com/using-x/x-supported-browsers">Help Center</a>
    </p>
  </div>
</body>
</html>
"""


class TestHtmlMetadata:
    def test_extracts_title_and_description_with_entity_unescaping(self) -> None:
        html = """
        <html>
          <head>
            <title>Tom &amp; Jerry&#39;s &quot;Guide&quot; &mdash; Part 1</title>
            <meta content="Line one\n   line two &amp; more" NAME="Description" />
          </head>
        </html>
        """
        title, description = extract_html_metadata(html)
        assert title == 'Tom & Jerry\'s "Guide" — Part 1'
        assert description == "Line one line two & more"

    def test_falls_back_to_og_and_twitter_meta_tags(self) -> None:
        html_og = """
        <html><head>
          <meta property="og:title" content="OG Title" />
          <meta property="og:description" content="OG Description" />
        </head></html>
        """
        assert extract_html_metadata(html_og) == ("OG Title", "OG Description")

        html_twitter = """
        <html><head>
          <meta name="twitter:title" content="Twitter Title" />
          <meta name="twitter:description" content="Twitter Description" />
        </head></html>
        """
        assert extract_html_metadata(html_twitter) == ("Twitter Title", "Twitter Description")


class TestJsDisabledShell:
    def test_detects_x_js_disabled_shell_with_and_without_extracted_content(self) -> None:
        url = "https://x.com/hanghuang_/status/2113756975414874294"
        extracted = (
            '<div class="errorContainer"><h1>JavaScript is not available.</h1>'
            "<p>We’ve detected that JavaScript is disabled in this browser. Please enable "
            "JavaScript or switch to a supported browser to continue using x.com.</p></div>"
        )
        assert is_js_disabled_shell(url=url, title="X", content=extracted)
        assert is_js_disabled_shell(url=url, title="X", content=None, html_content=X_JS_SHELL_HTML)

    def test_detects_generic_spa_js_shell(self) -> None:
        html = (
            "<html><head><title>App</title></head>"
            "<body><noscript>You need to enable JavaScript to run this app.</noscript></body></html>"
        )
        assert is_js_disabled_shell(
            url="https://app.example.com", title="App", content=None, html_content=html
        )

    def test_does_not_flag_short_normal_page_or_long_article(self) -> None:
        assert not is_js_disabled_shell(
            url="https://example.com/note",
            title="Short Note",
            content="<p>Just a concise note about progressive enhancement.</p>",
        )
        article = (
            "<article><p>Sometimes sites say JavaScript is not available and "
            "JavaScript is disabled in this browser when serving crawlers. "
            + ("Here is detailed technical analysis explaining why this happens. " * 20)
            + "</p></article>"
        )
        assert not is_js_disabled_shell(
            url="https://x.com/user/status/123", title="X", content=article
        )


class TestXOEmbedFetcher:
    @pytest.mark.parametrize(
        "url",
        [
            "https://x.com/hanghuang_/status/2113756975414874294",
            "https://www.x.com/hanghuang_/status/2113756975414874294?s=20&t=abc",
            "https://mobile.x.com/hanghuang_/statuses/2113756975414874294",
            "https://twitter.com/hanghuang_/status/2113756975414874294/photo/1",
            "https://www.twitter.com/i/status/2113756975414874294",
            "https://mobile.twitter.com/i/web/status/2113756975414874294",
        ],
    )
    def test_supports_public_status_urls(self, url: str) -> None:
        assert XOEmbedFetcher().supports(url)

    @pytest.mark.parametrize(
        "url",
        [
            "https://x.com/hanghuang_",
            "https://x.com/home",
            "https://example.com/hanghuang_/status/2113756975414874294",
            "https://user:pass@x.com/hanghuang_/status/2113756975414874294",
            "ftp://x.com/hanghuang_/status/2113756975414874294",
        ],
    )
    def test_rejects_non_status_or_invalid_urls(self, url: str) -> None:
        assert not XOEmbedFetcher().supports(url)

    async def test_fetches_sanitizes_and_formats_oembed_post(self, monkeypatch) -> None:
        seen_urls: list[str] = []

        def respond(request: httpx.Request) -> httpx.Response:
            seen_urls.append(str(request.url))
            return httpx.Response(
                200,
                headers={"content-type": "application/json; charset=utf-8"},
                json={
                    "url": "https://x.com/hanghuang_/status/2113756975414874294",
                    "author_name": "Hang Huang ☁️",
                    "html": (
                        '<blockquote class="twitter-tweet">'
                        '<p lang="en" dir="ltr">'
                        "Trying to gather InstaBox use cases so we can decide what to build next."
                        "<br><br>"
                        "Share how you use InstaBox in the comments. I&#39;ll reach out about "
                        "interesting cases and send you a surprise gift."
                        "</p>&mdash; Hang Huang ☁️ (@hanghuang_) "
                        '<a href="https://x.com/hanghuang_/status/2113756975414874294">Oct 23</a>'
                        "</blockquote>"
                        '<script async src="https://platform.x.com/widgets.js"></script>'
                    ),
                },
            )

        monkeypatch.setattr(
            "glean_rss.fetchers.x_oembed.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(respond), **kwargs),
        )
        page = await XOEmbedFetcher().fetch(
            "https://twitter.com/hanghuang_/status/2113756975414874294?s=46&t=xyz#frag",
            FetchOptions(),
        )
        assert len(seen_urls) == 1
        params = parse_qs(urlsplit(seen_urls[0]).query)
        assert params["url"] == ["https://x.com/hanghuang_/status/2113756975414874294"]
        assert params["omit_script"] == ["true"]

        assert page is not None
        assert page.source == "x_oembed"
        assert page.url == "https://x.com/hanghuang_/status/2113756975414874294"
        assert page.excerpt is not None
        assert "next. Share how you use InstaBox" in page.excerpt
        assert page.title is not None
        assert page.title.startswith('Hang Huang ☁️ on X: "Trying to gather InstaBox')
        assert page.title.endswith('…"')
        assert page.content is not None
        assert "<blockquote" in page.content
        assert "<script" not in page.content

    async def test_media_only_tweet_uses_author_title(self, monkeypatch) -> None:
        def respond(_: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                headers={"content-type": "application/json"},
                json={
                    "url": "https://x.com/alice/status/42",
                    "author_name": "Alice",
                    "html": '<blockquote class="twitter-tweet"><a href="https://t.co/abc">pic</a></blockquote>',
                },
            )

        monkeypatch.setattr(
            "glean_rss.fetchers.x_oembed.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(respond), **kwargs),
        )
        page = await XOEmbedFetcher().fetch("https://x.com/alice/status/42", FetchOptions())
        assert page is not None
        assert page.title == "Alice on X"
        assert page.excerpt is None

    @pytest.mark.parametrize(
        "response",
        [
            httpx.Response(404, headers={"content-type": "application/json"}, text="{}"),
            httpx.Response(200, headers={"content-type": "application/json"}, text="not-json"),
            httpx.Response(
                200,
                headers={"content-type": "application/json"},
                json={
                    "url": "https://x.com/alice",
                    "html": '<a class="twitter-timeline" href="https://x.com/alice">Posts</a>',
                },
            ),
        ],
    )
    async def test_returns_none_on_error_bad_json_or_non_blockquote(
        self, monkeypatch, response: httpx.Response
    ) -> None:
        monkeypatch.setattr(
            "glean_rss.fetchers.x_oembed.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(
                transport=httpx.MockTransport(lambda _: response), **kwargs
            ),
        )
        assert await XOEmbedFetcher().fetch("https://x.com/alice/status/42", FetchOptions()) is None


class TestStandardWebFetcher:
    async def test_uses_firecrawl_metadata_and_content(self, monkeypatch) -> None:
        expected = FetchedPage(
            url="https://example.com/final",
            title="Firecrawl Title",
            excerpt="Firecrawl Excerpt",
            content=f"<p>{LONG_ARTICLE}</p>",
            source="firecrawl",
        )

        async def fake_firecrawl(*_args, **_kwargs):
            return expected

        monkeypatch.setattr("glean_rss.fetchers.standard.fetch_firecrawl_page", fake_firecrawl)
        result = await StandardWebFetcher().fetch(
            "https://example.com/start",
            FetchOptions(firecrawl_url="http://firecrawl:3002"),
        )
        assert result == expected

    async def test_falls_back_from_renderer_metadata_to_static_http(self, monkeypatch) -> None:
        async def fake_render(*_args, **_kwargs):
            return (
                '<html><head><title>Rendered Title</title><meta name="description" content="Rendered Desc"></head><body><p>tiny</p></body></html>',
                "https://example.com/rendered",
            )

        monkeypatch.setattr("glean_rss.fetchers.standard.render_article_html", fake_render)
        monkeypatch.setattr(
            "glean_rss.fetchers.standard.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda req: httpx.Response(
                        200,
                        request=req,
                        headers={"content-type": "text/html"},
                        text=f"<html><head><title>Static Title</title></head><body><article><p>{LONG_ARTICLE}</p><img src='/pic.png'></article></body></html>",
                    )
                ),
                **kwargs,
            ),
        )
        result = await StandardWebFetcher().fetch(
            "https://example.com/story",
            FetchOptions(renderer_url="http://renderer:8000"),
        )
        assert result is not None
        assert result.source == "http"
        assert result.title == "Static Title"
        assert result.content is not None
        assert "https://example.com/pic.png" in result.content

    async def test_returns_renderer_metadata_if_static_http_fails(self, monkeypatch) -> None:
        async def fake_render(*_args, **_kwargs):
            return (
                '<html><head><title>Rendered Title</title><meta name="description" content="Rendered Desc"></head><body><p>tiny</p></body></html>',
                "https://example.com/rendered",
            )

        def fail(_: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("offline")

        monkeypatch.setattr("glean_rss.fetchers.standard.render_article_html", fake_render)
        monkeypatch.setattr(
            "glean_rss.fetchers.standard.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(fail), **kwargs),
        )
        result = await StandardWebFetcher().fetch(
            "https://example.com/story",
            FetchOptions(renderer_url="http://renderer:8000"),
        )
        assert result == FetchedPage(
            url="https://example.com/rendered",
            title="Rendered Title",
            excerpt="Rendered Desc",
            content=None,
            source="renderer",
        )

    async def test_static_http_resolves_redirect_and_rejects_js_shell(self, monkeypatch) -> None:
        def redirect_then_article(request: httpx.Request) -> httpx.Response:
            if request.url.host == "short.example":
                return httpx.Response(
                    302, headers={"location": "https://article.example/posts/hello"}
                )
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                text=(
                    "<html><head><title>Redirected &amp; Clean</title>"
                    '<meta name="description" content="Summary"></head>'
                    f'<body><article><p>{LONG_ARTICLE}</p><img src="../hero.png"></article></body></html>'
                ),
            )

        monkeypatch.setattr(
            "glean_rss.fetchers.standard.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(
                transport=httpx.MockTransport(redirect_then_article), **kwargs
            ),
        )
        page = await StandardWebFetcher().fetch("https://short.example/abc", FetchOptions())
        assert page is not None
        assert page.url == "https://article.example/posts/hello"
        assert page.title == "Redirected & Clean"
        assert page.excerpt == "Summary"
        assert page.content is not None
        assert "https://article.example/hero.png" in page.content

        monkeypatch.setattr(
            "glean_rss.fetchers.standard.safe_async_client",
            lambda **kwargs: httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda req: httpx.Response(
                        200,
                        request=req,
                        headers={"content-type": "text/html"},
                        text=X_JS_SHELL_HTML,
                    )
                ),
                **kwargs,
            ),
        )
        assert (
            await StandardWebFetcher().fetch(
                "https://x.com/hanghuang_/status/2113756975414874294", FetchOptions()
            )
            is None
        )


class TestContentFetchRouter:
    async def test_routes_to_site_fetcher_then_falls_back_on_none_or_error(self) -> None:
        calls: list[str] = []

        class StubSite:
            def __init__(self, name: str, result: FetchedPage | None, boom: bool = False) -> None:
                self.name = name
                self._result = result
                self._boom = boom

            def supports(self, url: str) -> bool:
                return "x.com" in url

            async def fetch(self, _url: str, _options: FetchOptions) -> FetchedPage | None:
                calls.append(self.name)
                if self._boom:
                    raise RuntimeError("boom")
                return self._result

        class StubFallback:
            name = "fallback"

            def supports(self, _url: str) -> bool:
                return True

            async def fetch(self, url: str, _options: FetchOptions) -> FetchedPage | None:
                calls.append("fallback")
                return FetchedPage(url=url, title="Fallback", source="http")

        winner = FetchedPage(url="https://x.com/a/status/1", title="Site", source="x_oembed")
        router_ok = ContentFetchRouter([StubSite("site", winner)], StubFallback())
        assert await router_ok.fetch("https://x.com/a/status/1") == winner
        assert calls == ["site"]

        calls.clear()
        router_fallback = ContentFetchRouter(
            [StubSite("none", None), StubSite("err", None, boom=True)],
            StubFallback(),
        )
        res = await router_fallback.fetch("https://x.com/a/status/1")
        assert res is not None and res.title == "Fallback"
        assert calls == ["none", "err", "fallback"]

    async def test_blocks_ssrf_before_invoking_site_fetcher(self) -> None:
        invoked = False

        class Site:
            name = "site"

            def supports(self, _url: str) -> bool:
                return True

            async def fetch(self, _url: str, _options: FetchOptions) -> FetchedPage | None:
                nonlocal invoked
                invoked = True
                return FetchedPage(url="http://127.0.0.1/secret", title="Oops")

        router = ContentFetchRouter([Site()], Site())
        assert await router.fetch("http://127.0.0.1/secret") is None
        assert not invoked
