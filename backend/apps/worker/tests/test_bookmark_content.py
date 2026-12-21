"""Metadata jobs preserve edits, use X oEmbed, and surface fetch failures."""

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import httpx
import pytest

from glean_database.models import Bookmark, User
from glean_worker.tasks import bookmark_metadata


@pytest.mark.parametrize("result", ["success", "network", "non_html", "rss_snapshot"])
async def test_fetch_status_and_edits_in_flight(db_session, monkeypatch, result):
    monkeypatch.delenv("GLEAN_FIRECRAWL_URL", raising=False)
    monkeypatch.delenv("GLEAN_ARTICLE_RENDERER_URL", raising=False)
    user = User()
    db_session.add(user)
    await db_session.flush()
    bookmark = Bookmark(
        user_id=user.id, url="https://example.org/test", title="https://example.org/test"
    )
    db_session.add(bookmark)
    await db_session.commit()

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    async def get(url):
        # Simulate a user edit after the job began fetching.
        bookmark.title = "My edited title"
        bookmark.title_edited = True
        bookmark.excerpt = ""
        bookmark.excerpt_edited = True
        if result == "rss_snapshot":
            bookmark.content = "<p>RSS summary</p>"
            bookmark.snapshot_status = "done"
        await db_session.commit()
        if result in {"network", "rss_snapshot"}:
            raise httpx.ConnectError("offline")
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            headers={"content-type": "application/pdf" if result == "non_html" else "text/html"},
            text='<title>Remote title</title><meta name="description" content="Remote summary"><p>Body</p>',
        )

    @asynccontextmanager
    async def stream(_method, url, **_kwargs):
        yield await get(url)

    @asynccontextmanager
    async def http_client(**kwargs):
        yield type("Client", (), {"get": staticmethod(get), "stream": staticmethod(stream)})()

    monkeypatch.setattr(bookmark_metadata, "get_session_context", session_context)
    monkeypatch.setattr("glean_rss.fetchers.standard.safe_async_client", http_client)
    monkeypatch.setattr(
        "glean_rss.fetchers.standard.extract_fulltext",
        AsyncMock(return_value="<p>Saved body</p>"),
    )
    await bookmark_metadata.fetch_bookmark_metadata_task({}, bookmark.id)
    await db_session.refresh(bookmark)
    assert bookmark.title == "My edited title"
    assert bookmark.excerpt == ""
    assert bookmark.snapshot_status == (
        "done" if result in {"success", "rss_snapshot"} else "failed"
    )
    expected_content = {"success": "<p>Saved body</p>", "rss_snapshot": "<p>RSS summary</p>"}
    assert bookmark.content == expected_content.get(result)


@pytest.mark.parametrize("title_edited", [False, True])
async def test_x_bookmark_uses_oembed_and_respects_user_edits(
    db_session, monkeypatch, title_edited
):
    monkeypatch.delenv("GLEAN_FIRECRAWL_URL", raising=False)
    monkeypatch.delenv("GLEAN_ARTICLE_RENDERER_URL", raising=False)
    url = "https://x.com/hanghuang_/status/2113756975414874294"
    user = User()
    db_session.add(user)
    await db_session.flush()
    bookmark = Bookmark(
        user_id=user.id,
        url=url,
        title="Custom X Title" if title_edited else url,
        title_edited=title_edited,
    )
    db_session.add(bookmark)
    await db_session.commit()

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    def respond(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"content-type": "application/json"},
            json={
                "url": url,
                "author_name": "Hang Huang ☁️",
                "html": (
                    '<blockquote class="twitter-tweet">'
                    "<p>Trying to gather InstaBox use cases.<br><br>Share yours below.</p>"
                    f'<a href="{url}">October 23, 2026</a></blockquote>'
                    '<script async src="https://platform.x.com/widgets.js"></script>'
                ),
            },
        )

    monkeypatch.setattr(bookmark_metadata, "get_session_context", session_context)
    monkeypatch.setattr(
        "glean_rss.fetchers.x_oembed.safe_async_client",
        lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(respond), **kwargs),
    )

    result = await bookmark_metadata.fetch_bookmark_metadata_task({}, bookmark.id)
    await db_session.refresh(bookmark)

    assert result["status"] == "success"
    assert bookmark.snapshot_status == "done"
    if title_edited:
        assert bookmark.title == "Custom X Title"
    else:
        assert bookmark.title == (
            'Hang Huang ☁️ on X: "Trying to gather InstaBox use cases. Share yours below."'
        )
    assert bookmark.excerpt == "Trying to gather InstaBox use cases. Share yours below."
    assert bookmark.content is not None
    assert "<blockquote" in bookmark.content
    assert "<script" not in bookmark.content


async def test_x_oembed_failure_falls_back_and_rejects_js_shell(db_session, monkeypatch):
    monkeypatch.delenv("GLEAN_FIRECRAWL_URL", raising=False)
    monkeypatch.delenv("GLEAN_ARTICLE_RENDERER_URL", raising=False)
    url = "https://x.com/hanghuang_/status/2113756975414874294"
    user = User()
    db_session.add(user)
    await db_session.flush()
    bookmark = Bookmark(user_id=user.id, url=url, title=url)
    db_session.add(bookmark)
    await db_session.commit()

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    monkeypatch.setattr(bookmark_metadata, "get_session_context", session_context)
    monkeypatch.setattr(
        "glean_rss.fetchers.x_oembed.safe_async_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: httpx.Response(404)), **kwargs
        ),
    )
    monkeypatch.setattr(
        "glean_rss.fetchers.standard.safe_async_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda req: httpx.Response(
                    200,
                    request=req,
                    headers={"content-type": "text/html"},
                    text=(
                        "<html><head><title>X</title></head>"
                        '<body><div class="errorContainer"><h1>JavaScript is not available.</h1>'
                        "<p>We’ve detected that JavaScript is disabled in this browser. "
                        "Please enable JavaScript or switch to a supported browser.</p></div></body></html>"
                    ),
                )
            ),
            **kwargs,
        ),
    )

    result = await bookmark_metadata.fetch_bookmark_metadata_task({}, bookmark.id)
    await db_session.refresh(bookmark)

    assert result["status"] == "error"
    assert bookmark.snapshot_status == "failed"
    assert bookmark.title == url
    assert bookmark.content is None
