"""Tests for custom article extraction and scoped credentials."""

import httpx

from glean_rss import extractor


async def test_selector_sanitizes_content_and_resolves_urls(monkeypatch):
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.host == "article.example":
            return httpx.Response(302, headers={"Location": "https://other.example/posts/page"})

        return httpx.Response(
            200,
            headers={"Content-Type": "text/html"},
            text="""<aside>Menu</aside><article class="body" onclick="bad()">
              <p>Short valid article.</p><script>bad()</script><a href="related">Read more</a>
            </article>""",
        )

    monkeypatch.setattr(
        extractor,
        "safe_async_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(respond), follow_redirects=True, **kwargs
        ),
    )
    content = await extractor.fetch_and_extract_fulltext(
        "https://article.example/start",
        selector="article.body",
        request_origin="https://article.example/",
        cookie="sid=private",
        headers={"Authorization": "Bearer private", "X-Article-Key": "private"},
    )
    assert requests[0].headers.get("Cookie") == "sid=private"
    assert requests[0].headers.get("Authorization") == "Bearer private"
    assert requests[0].headers.get("X-Article-Key") == "private"
    assert "Cookie" not in requests[1].headers
    assert "Authorization" not in requests[1].headers
    assert "X-Article-Key" not in requests[1].headers

    assert content is not None
    assert "Short valid article." in content
    assert "https://other.example/posts/related" in content
    assert "Menu" not in content
    assert "onclick" not in content
    assert "<script" not in content


async def test_renderer_falls_back_to_static_http(monkeypatch):
    async def unavailable(*_args):
        raise httpx.ConnectError("Renderer not running")

    def respond(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Type": "text/html"},
            text="<article>Static fallback</article>",
        )

    monkeypatch.setattr(extractor, "_render_article", unavailable)
    monkeypatch.setattr(
        extractor,
        "safe_async_client",
        lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(respond), **kwargs),
    )
    assert (
        await extractor.fetch_and_extract_fulltext(
            "https://article.example/story", selector="article", renderer_url="http://renderer"
        )
        == "Static fallback"
    )
    assert (
        await extractor.fetch_and_extract_fulltext(
            "https://article.example/story", selector="#missing"
        )
        is None
    )
