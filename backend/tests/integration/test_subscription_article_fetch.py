"""Verify the feed worker applies article rules only for the owning subscriber."""

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

from glean_core.services.entry_service import EntryService
from glean_database.models import Feed, Subscription, User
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
