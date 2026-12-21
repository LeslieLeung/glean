"""Firecrawl Local response handling and reading markup regressions."""

from unittest.mock import patch

import httpx
import pytest

from glean_rss.firecrawl import fetch_firecrawl_article, fetch_firecrawl_page, improves_article

ARTICLE_TEXT = "完整文章包含原始的正文，而不只是新闻摘要。" * 8


def local_page(html: str) -> dict[str, object]:
    return {
        "html": html,
        "source": "local",
        "metadata": {
            "url": "https://example.com/redirected/post/",
            "statusCode": 200,
            "contentType": "text/html; charset=utf-8",
        },
    }


async def test_extracts_local_article_and_resolves_reader_markup() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url == httpx.URL("http://firecrawl:3002/v2/scrape")
        assert request.headers["authorization"] == "Bearer test-token"
        assert b'"Accept-Language":"zh-CN"' in request.content
        assert b'"formats":["html","markdown"]' in request.content
        return httpx.Response(
            200,
            json={
                "success": True,
                "data": local_page(
                    "<div hidden>Hidden widget</div>"
                    '<a href="#notes">Footnote</a><a href="#missing">Original page</a>'
                    f'<p id="notes">{ARTICLE_TEXT}</p>'
                    '<script>unsafe()</script><pre data-language="python">x = 1</pre>'
                    '<picture><source data-srcset="//cdn.example.com/large.png 2x">'
                    '<img src="placeholder.png" data-original="../image.png"></picture>'
                ),
            },
        )

    transport = httpx.MockTransport(respond)
    with patch(
        "glean_rss.firecrawl.httpx.AsyncClient",
        return_value=httpx.AsyncClient(transport=transport),
    ):
        result = await fetch_firecrawl_article(
            "https://example.com/post",
            "http://firecrawl:3002",
            token="test-token",
            language="zh_CN",
        )

    assert result is not None
    assert ARTICLE_TEXT in result
    assert 'href="#notes"' in result
    assert 'href="https://example.com/redirected/post/#missing"' in result
    assert 'src="https://example.com/redirected/image.png"' in result
    assert 'srcset="https://cdn.example.com/large.png 2x"' in result
    assert 'data-language="python"' in result
    assert "Hidden widget" not in result
    assert "unsafe()" not in result


@pytest.mark.parametrize(
    "extra", [{"blocked": True}, {"source": "firecrawl-cloud"}, {"metadata": None}]
)
async def test_rejects_blocked_cloud_and_malformed_results(extra: dict[str, object]) -> None:
    page = {**local_page(f"<p>{ARTICLE_TEXT}</p>"), **extra}
    transport = httpx.MockTransport(
        lambda _: httpx.Response(200, json={"success": True, "data": page})
    )
    with patch(
        "glean_rss.firecrawl.httpx.AsyncClient",
        return_value=httpx.AsyncClient(transport=transport),
    ):
        assert (
            await fetch_firecrawl_article("https://example.com/", "http://firecrawl:3002") is None
        )


async def test_does_not_send_internal_targets_to_the_service() -> None:
    with patch("glean_rss.firecrawl.httpx.AsyncClient") as client:
        assert await fetch_firecrawl_article("http://127.0.0.1/", "http://firecrawl:3002") is None
    client.assert_not_called()


def test_preserves_existing_content_if_new_extraction_is_shorter() -> None:
    assert not improves_article("<p>Teaser</p>", f"<p>{ARTICLE_TEXT}</p>")
    assert improves_article(f"<p>{ARTICLE_TEXT}</p>", "<p>Teaser</p>")


async def test_fetch_firecrawl_page_returns_metadata_and_rejects_js_shell() -> None:
    page_data = local_page(f"<p>{ARTICLE_TEXT}</p>")
    page_data["metadata"] = {
        "url": "https://example.com/post",
        "statusCode": 200,
        "contentType": "text/html; charset=utf-8",
        "ogTitle": "OG Post &amp; Title",
        "ogDescription": "OG Post Summary",
    }
    transport = httpx.MockTransport(
        lambda _: httpx.Response(200, json={"success": True, "data": page_data})
    )
    with patch(
        "glean_rss.firecrawl.httpx.AsyncClient",
        return_value=httpx.AsyncClient(transport=transport),
    ):
        page = await fetch_firecrawl_page("https://example.com/post", "http://firecrawl:3002")

    assert page is not None
    assert page.title == "OG Post & Title"
    assert page.excerpt == "OG Post Summary"
    assert page.source == "firecrawl"
    assert page.content is not None and ARTICLE_TEXT in page.content

    shell_data = local_page(
        "<div><h1>JavaScript is not available.</h1>"
        "<p>We’ve detected that JavaScript is disabled in this browser. Please enable "
        "JavaScript or switch to a supported browser to continue using x.com.</p></div>"
    )
    shell_data["metadata"] = {
        "url": "https://x.com/hanghuang_/status/2113756975414874294",
        "statusCode": 200,
        "contentType": "text/html; charset=utf-8",
        "title": "X",
    }
    shell_transport = httpx.MockTransport(
        lambda _: httpx.Response(200, json={"success": True, "data": shell_data})
    )
    with patch(
        "glean_rss.firecrawl.httpx.AsyncClient",
        return_value=httpx.AsyncClient(transport=shell_transport),
    ):
        assert (
            await fetch_firecrawl_page(
                "https://x.com/hanghuang_/status/2113756975414874294", "http://firecrawl:3002"
            )
            is None
        )
