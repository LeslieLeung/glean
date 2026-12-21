"""Verify the feed worker applies article rules only for the owning subscriber."""

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

from sqlalchemy import select

from glean_core.services.entry_service import EntryService
from glean_database.models import Entry, Feed, Subscription, User
from glean_rss import FetchedPage
from glean_rss.parser import ParsedEntry, ParsedFeed
from glean_worker.tasks import article_fetch, feed_fetcher


async def test_forced_fulltext_for_one_subscriber(
    db_session, test_user, test_mock_redis, monkeypatch
):
    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    feed = Feed(url="https://article.example/feed.xml", title="Article feed")
    other_user = User(name="Other subscriber")
    db_session.add_all([feed, other_user])
    await db_session.flush()
    force_sub = Subscription(
        user_id=test_user.id,
        feed_id=feed.id,
        article_fetch_rules={"force_fulltext": True, "css_selector": "article"},
    )
    other = Subscription(
        user_id=other_user.id, feed_id=feed.id, article_fetch_rules={"css_selector": "main"}
    )
    db_session.add_all([force_sub, other])
    await db_session.commit()

    entry = ParsedEntry(
        {
            "id": "article",
            "title": "Article",
            "link": "https://example.com/article",
            "content": [{"value": "<p>Shared RSS content</p>"}],
        }
    )
    assert entry.has_full_content
    parsed = ParsedFeed({})
    parsed.entries = [entry]
    monkeypatch.setattr(feed_fetcher, "get_session_context", session_context)
    monkeypatch.setattr(article_fetch, "get_session_context", session_context)
    monkeypatch.setattr(feed_fetcher, "fetch_feed", AsyncMock(return_value=(b"", {})))
    monkeypatch.setattr(feed_fetcher, "parse_feed", AsyncMock(return_value=parsed))
    monkeypatch.setattr(feed_fetcher, "_should_embed_entries", AsyncMock(return_value=False))
    extract = AsyncMock(return_value="<p>Private full text</p>")
    monkeypatch.setattr(article_fetch, "fetch_and_extract_fulltext", extract)

    result = await feed_fetcher.fetch_feed_task({"redis": test_mock_redis}, feed.id)
    assert result["new_entries"] == 1
    [(name, (sub_id, candidates))] = test_mock_redis.enqueued_jobs
    assert name == "fetch_subscription_articles"
    assert sub_id == force_sub.id
    [(entry_id, has_fulltext)] = candidates
    assert has_fulltext
    await article_fetch.fetch_subscription_articles({}, sub_id, candidates)
    await article_fetch.fetch_subscription_articles({}, sub_id, candidates)
    extract.assert_awaited_once_with(
        entry.url,
        selector="article",
        request_origin=None,
        headers=None,
        cookie=None,
        renderer_url=None,
    )

    entries = EntryService(db_session)
    assert (await entries.get_entry(entry_id, test_user.id)).content == "<p>Private full text</p>"
    assert (await entries.get_entry(entry_id, other_user.id)).content == "<p>Shared RSS content</p>"
    assert (await entries.get_entries(test_user.id)).items[0].content == "<p>Private full text</p>"
    assert (await entries.get_entries(other_user.id)).items[
        0
    ].content == "<p>Shared RSS content</p>"


async def test_opening_legacy_entry_queues_and_displays_public_fulltext(
    client, auth_headers, db_session, test_user, test_mock_redis, monkeypatch
):
    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    feed = Feed(url="https://article.example/legacy-feed.xml", title="Legacy feed")
    db_session.add(feed)
    await db_session.flush()
    db_session.add(Subscription(user_id=test_user.id, feed_id=feed.id))
    entry = Entry(
        feed_id=feed.id,
        url="https://example.com/legacy",
        title="Legacy story",
        content="<p>RSS excerpt</p>",
        embedding_status="done",
    )
    db_session.add(entry)
    await db_session.commit()

    monkeypatch.setenv("GLEAN_FIRECRAWL_URL", "http://firecrawl:3002")
    monkeypatch.setattr(article_fetch, "get_session_context", session_context)
    fulltext = "<p>RSS excerpt followed by the rest of the original article.</p>"
    extract = AsyncMock(
        return_value=FetchedPage(url=entry.url, content=fulltext, source="firecrawl")
    )
    monkeypatch.setattr(article_fetch, "fetch_page_content", extract)

    path = f"/api/entries/{entry.id}"
    initial = await client.get(path, headers=auth_headers)
    assert initial.status_code == 200
    assert initial.json()["fulltext_pending"] is True
    assert initial.json()["content"] == entry.content
    assert test_mock_redis.enqueued_jobs == [("fetch_public_article", (entry.id,))]

    await article_fetch.fetch_public_article({"redis": test_mock_redis}, entry.id)

    completed = await client.get(path, headers=auth_headers)
    assert completed.status_code == 200
    assert completed.json()["fulltext_pending"] is False
    assert completed.json()["content"] == fulltext
    assert entry.embedding_status == "pending"
    assert test_mock_redis.enqueued_jobs == [
        ("fetch_public_article", (entry.id,)),
        ("generate_entry_embedding", (entry.id,)),
    ]
    extract.assert_awaited_once()


async def test_feed_import_queues_excerpts_and_caches_known_full_content(
    db_session, test_mock_redis, monkeypatch
):
    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    test_feed = Feed(url="https://article.example/import-feed.xml", title="Import feed")
    db_session.add(test_feed)
    await db_session.commit()

    parsed = ParsedFeed({})
    parsed.entries = [
        ParsedEntry(
            {
                "id": "preview",
                "title": "Preview",
                "link": "https://example.com/preview",
                "summary": "<p>Feed excerpt</p>",
            }
        ),
        ParsedEntry(
            {
                "id": "full",
                "title": "Full",
                "link": "https://example.com/full",
                "summary": "<p>Summary</p>",
                "content": [{"value": "<p>Body supplied by the feed</p>"}],
            }
        ),
    ]
    monkeypatch.setenv("GLEAN_FIRECRAWL_URL", "http://firecrawl:3002")
    monkeypatch.setattr(feed_fetcher, "get_session_context", session_context)
    monkeypatch.setattr(feed_fetcher, "fetch_feed", AsyncMock(return_value=(b"", {})))
    monkeypatch.setattr(feed_fetcher, "parse_feed", AsyncMock(return_value=parsed))
    monkeypatch.setattr(feed_fetcher, "_should_embed_entries", AsyncMock(return_value=False))
    fetch_inline = AsyncMock()
    monkeypatch.setattr(feed_fetcher, "fetch_page_content", fetch_inline)

    test_mock_redis.reset()
    result = await feed_fetcher.fetch_feed_task({"redis": test_mock_redis}, test_feed.id)

    assert result["new_entries"] == 2
    fetch_inline.assert_not_awaited()
    entries = {
        entry.guid: entry
        for entry in await db_session.scalars(select(Entry).where(Entry.feed_id == test_feed.id))
    }
    assert entries["preview"].content == "<p>Feed excerpt</p>"
    assert entries["preview"].fulltext_source is None
    assert entries["full"].fulltext_source == "feed"
    assert test_mock_redis.enqueued_jobs == [("fetch_public_article", (entries["preview"].id,))]


async def test_fetch_public_article_uses_x_oembed_source(
    db_session, test_user, test_mock_redis, monkeypatch
):
    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    feed = Feed(url="https://article.example/x-feed.xml", title="X feed")
    db_session.add(feed)
    await db_session.flush()
    db_session.add(Subscription(user_id=test_user.id, feed_id=feed.id))
    entry = Entry(
        feed_id=feed.id,
        url="https://x.com/hanghuang_/status/2113756975414874294",
        title="Post",
        content="<p>Short</p>",
        embedding_status="done",
    )
    db_session.add(entry)
    await db_session.commit()

    oembed_html = (
        "<blockquote><p>Full tweet content loaded from oEmbed with enough detail to improve "
        "on the original short preview stored in the feed.</p></blockquote>"
    )
    monkeypatch.setenv("GLEAN_FIRECRAWL_URL", "http://firecrawl:3002")
    monkeypatch.setattr(article_fetch, "get_session_context", session_context)
    monkeypatch.setattr(
        article_fetch,
        "fetch_page_content",
        AsyncMock(return_value=FetchedPage(url=entry.url, content=oembed_html, source="x_oembed")),
    )

    await article_fetch.fetch_public_article({"redis": test_mock_redis}, entry.id)
    await db_session.refresh(entry)
    assert entry.content == oembed_html
    assert entry.fulltext_source == "x_oembed"
