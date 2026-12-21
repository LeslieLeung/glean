"""Integration tests for virtual feeds, scoped API tokens, ingest API, and MCP tools."""

from contextlib import asynccontextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from httpx import AsyncClient
from mcp.server.auth.middleware.auth_context import auth_context_var
from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
from mcp.server.auth.provider import AccessToken
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from glean_api.mcp.auth import APITokenVerifier
from glean_api.mcp.tools.entries import get_entry, list_entries_by_date, search_entries
from glean_api.mcp.tools.subscriptions import list_subscriptions
from glean_api.mcp.tools.virtual_feeds import create_virtual_feed, push_to_virtual_feed
from glean_core.schemas.user import UserCreate
from glean_core.services import APITokenService, FeedService, UserService
from glean_database.models import Entry, Feed, FeedSourceType, Subscription, User
from glean_worker.tasks.feed_fetcher import fetch_feed_task


async def _create_second_user(
    client: AsyncClient, db_session: AsyncSession, email: str = "other-vf@example.com"
) -> tuple[User, dict[str, str]]:
    user_service = UserService(db_session)
    user = await user_service.create_user(
        UserCreate(email=email, name="Other User", password="OtherPassword123")
    )
    await db_session.commit()
    login = await client.post(
        "/api/auth/login",
        json={"email": email, "password": "OtherPassword123"},
    )
    assert login.status_code == 200
    return user, {"Authorization": f"Bearer {login.json()['tokens']['access_token']}"}


class TestVirtualFeedLifecycle:
    """Test virtual feed management, isolation, refresh guards, and OPML export."""

    @pytest.mark.asyncio
    async def test_create_update_delete_and_guards(
        self,
        client: AsyncClient,
        auth_headers: dict[str, str],
        db_session: AsyncSession,
        test_user: User,
        test_mock_redis,
        monkeypatch,
    ):
        # Create a virtual feed
        create_resp = await client.post(
            "/api/feeds/virtual",
            json={
                "title": "Daily Research Bot",
                "description": "Agent-curated digest",
                "ingest_config": {
                    "default_author": "Research Agent",
                    "enable_embedding": False,
                    "skip_classification": True,
                },
            },
            headers=auth_headers,
        )
        assert create_resp.status_code == 201
        sub = create_resp.json()
        feed_id = sub["feed_id"]
        sub_id = sub["id"]
        assert sub["feed"]["source_type"] == FeedSourceType.VIRTUAL.value
        assert sub["feed"]["owner_user_id"] == test_user.id
        assert sub["feed"]["url"] == f"virtual://glean/feeds/{feed_id}"
        assert sub["feed"]["ingest_config"]["default_author"] == "Research Agent"

        # Add a normal RSS feed alongside it to test refresh-all & OPML export
        rss_feed = Feed(url="https://example.com/rss.xml", title="Normal RSS", status="active")
        db_session.add(rss_feed)
        await db_session.flush()
        db_session.add(Subscription(user_id=test_user.id, feed_id=rss_feed.id))
        await db_session.commit()

        # Manual refresh of virtual feed is rejected
        refresh_resp = await client.post(f"/api/feeds/{sub_id}/refresh", headers=auth_headers)
        assert refresh_resp.status_code == 400

        # refresh-all only queues the RSS feed, skipping the virtual feed
        refresh_all = await client.post("/api/feeds/refresh-all", headers=auth_headers)
        assert refresh_all.status_code == 202
        assert refresh_all.json()["queued_count"] == 1

        # OPML export excludes virtual feeds
        opml_resp = await client.get("/api/feeds/export", headers=auth_headers)
        assert opml_resp.status_code == 200
        assert "https://example.com/rss.xml" in opml_resp.text
        assert "virtual://" not in opml_resp.text

        # Worker fetch_feed_task skips virtual feed cleanly
        @asynccontextmanager
        async def _use_test_session():
            yield db_session

        monkeypatch.setattr(
            "glean_worker.tasks.feed_fetcher.get_session_context", _use_test_session
        )
        worker_result = await fetch_feed_task({"redis": AsyncMock()}, feed_id)
        assert worker_result["status"] == "skipped"

        # Update virtual feed metadata
        patch_resp = await client.patch(
            f"/api/feeds/virtual/{feed_id}",
            json={"title": "Updated Research Bot", "language": "en", "auto_read_ads": True},
            headers=auth_headers,
        )
        assert patch_resp.status_code == 200
        assert patch_resp.json()["feed"]["title"] == "Updated Research Bot"
        assert patch_resp.json()["feed"]["language"] == "en"
        assert patch_resp.json()["auto_read_ads"] is True

        # Another user cannot update or subscribe to this private virtual feed
        other_user, other_headers = await _create_second_user(client, db_session)
        other_patch = await client.patch(
            f"/api/feeds/virtual/{feed_id}",
            json={"title": "Hijacked"},
            headers=other_headers,
        )
        assert other_patch.status_code == 404

        with pytest.raises(ValueError, match="Cannot subscribe to a private virtual feed"):
            await FeedService(db_session).create_subscription(
                other_user.id, f"virtual://glean/feeds/{feed_id}"
            )

        # Create a token scoped to this virtual feed, then delete the feed -> token keeps [] (not None)
        token_resp = await client.post(
            "/api/tokens",
            json={
                "name": "Scoped Bot",
                "scopes": ["feeds:ingest"],
                "scoped_feed_ids": [feed_id],
            },
            headers=auth_headers,
        )
        assert token_resp.status_code == 201
        token_id = token_resp.json()["id"]

        del_resp = await client.delete(f"/api/feeds/{sub_id}", headers=auth_headers)
        assert del_resp.status_code == 204

        tokens_list = (await client.get("/api/tokens", headers=auth_headers)).json()["tokens"]
        updated_token = next(t for t in tokens_list if t["id"] == token_id)
        assert updated_token["scoped_feed_ids"] == []


class TestScopedAPITokensAndIngest:
    """Test API token scope enforcement and REST ingest endpoints."""

    @pytest.mark.asyncio
    async def test_scope_enforcement_across_integrations(
        self,
        client: AsyncClient,
        auth_headers: dict[str, str],
        db_session: AsyncSession,
        test_user: User,
    ):
        vf_resp = await client.post(
            "/api/feeds/virtual",
            json={"title": "Bot Inbox"},
            headers=auth_headers,
        )
        assert vf_resp.status_code == 201
        feed_id = vf_resp.json()["feed_id"]

        # Create ingest-only token scoped to one feed
        ingest_token_resp = await client.post(
            "/api/tokens",
            json={
                "name": "Ingest Only",
                "scopes": ["feeds:ingest"],
                "scoped_feed_ids": [feed_id],
            },
            headers=auth_headers,
        )
        assert ingest_token_resp.status_code == 201
        ingest_data = ingest_token_resp.json()
        assert ingest_data["scopes"] == ["feeds:ingest"]
        assert ingest_data["scoped_feed_ids"] == [feed_id]
        assert ingest_data["supports_fever"] is False
        ingest_headers = {"Authorization": f"Bearer {ingest_data['token']}"}

        # Ingest-only token is rejected by browser extension (403)
        ext_resp = await client.get("/api/extension/connection", headers=ingest_headers)
        assert ext_resp.status_code == 403

        # Ingest-only token is rejected by Google Reader ClientLogin (403)
        assert test_user.email
        greader_login = await client.post(
            "/api/greader.php/accounts/ClientLogin",
            data={"Email": test_user.email, "Passwd": ingest_data["token"]},
        )
        assert greader_login.status_code == 403

        # Ingest-only token is rejected by feeds:manage endpoint (403)
        manage_resp = await client.post(
            "/api/ingest/feeds",
            json={"title": "Should Fail"},
            headers=ingest_headers,
        )
        assert manage_resp.status_code == 403

        # Default legacy-scope token cannot ingest (403)
        default_token_resp = await client.post(
            "/api/tokens",
            json={"name": "Default Token"},
            headers=auth_headers,
        )
        assert default_token_resp.status_code == 201
        default_data = default_token_resp.json()
        assert set(default_data["scopes"]) == {"mcp:read", "reader:sync", "extension:write"}
        assert default_data["supports_fever"] is True
        default_headers = {"Authorization": f"Bearer {default_data['token']}"}

        denied_ingest = await client.post(
            f"/api/ingest/feeds/{feed_id}/entries",
            json={"title": "Blocked"},
            headers=default_headers,
        )
        assert denied_ingest.status_code == 403

        # Updating token scopes via PATCH grants feeds:ingest and removes reader:sync
        patch_token = await client.patch(
            f"/api/tokens/{default_data['id']}",
            json={"scopes": ["mcp:read", "feeds:ingest"], "scoped_feed_ids": [feed_id]},
            headers=auth_headers,
        )
        assert patch_token.status_code == 200
        assert patch_token.json()["supports_fever"] is False
        assert patch_token.json()["scoped_feed_ids"] == [feed_id]

    @pytest.mark.asyncio
    async def test_ingest_formats_idempotency_upsert_batch_and_retention(
        self,
        client: AsyncClient,
        auth_headers: dict[str, str],
        db_session: AsyncSession,
        test_user: User,
    ):
        vf1 = (
            await client.post(
                "/api/feeds/virtual",
                json={
                    "title": "Agent Reports",
                    "ingest_config": {
                        "default_author": "Digest Bot",
                        "enable_embedding": False,
                        "skip_classification": True,
                        "retention_max_entries": 10,
                    },
                },
                headers=auth_headers,
            )
        ).json()
        vf2 = (
            await client.post(
                "/api/feeds/virtual",
                json={"title": "Other Virtual Feed"},
                headers=auth_headers,
            )
        ).json()
        feed1_id, feed2_id = vf1["feed_id"], vf2["feed_id"]

        scoped_token = (
            await client.post(
                "/api/tokens",
                json={
                    "name": "Feed 1 Writer",
                    "scopes": ["feeds:ingest"],
                    "scoped_feed_ids": [feed1_id],
                },
                headers=auth_headers,
            )
        ).json()["token"]
        headers = {"Authorization": f"Bearer {scoped_token}"}

        # Scoped token cannot write to vf2
        forbidden = await client.post(
            f"/api/ingest/feeds/{feed2_id}/entries",
            json={"title": "Wrong Feed"},
            headers=headers,
        )
        assert forbidden.status_code == 403

        # Default endpoint /api/ingest/entries auto-resolves single scoped feed + default HTML format
        html_resp = await client.post(
            "/api/ingest/entries",
            json={
                "title": "HTML Report",
                "content": "<p>Hello <b>world</b></p><script>alert(1)</script>",
                "external_id": "report-1",
            },
            headers=headers,
        )
        assert html_resp.status_code == 201
        html_item = html_resp.json()
        assert html_item["status"] == "created"
        assert html_item["feed_id"] == feed1_id
        assert html_item["url"] == ""

        db_entry = await db_session.get(Entry, html_item["entry_id"])
        assert db_entry is not None
        assert db_entry.content == "<p>Hello <b>world</b></p>"
        assert db_entry.author == "Digest Bot"
        assert db_entry.embedding_status == "skipped"
        assert db_entry.classification_status == "skipped"
        assert db_entry.fulltext_source == "ingest"
        assert db_entry.summary == "Hello world"

        # Duplicate external_id without upsert returns 200 duplicate
        dup_resp = await client.post(
            "/api/ingest/entries",
            json={"title": "HTML Report v2", "external_id": "report-1"},
            headers=headers,
        )
        assert dup_resp.status_code == 200
        assert dup_resp.json()["status"] == "duplicate"
        assert dup_resp.json()["entry_id"] == html_item["entry_id"]

        # Upsert updates entry in place with Markdown format
        upsert_resp = await client.post(
            "/api/ingest/entries",
            json={
                "title": "Markdown Report v2",
                "content": "# Heading\n\n- **Bold item**\n",
                "content_format": "markdown",
                "external_id": "report-1",
                "upsert": True,
            },
            headers=headers,
        )
        assert upsert_resp.status_code == 200
        assert upsert_resp.json()["status"] == "updated"
        await db_session.refresh(db_entry)
        assert db_entry.title == "Markdown Report v2"
        assert db_entry.content is not None
        assert "<h1>Heading</h1>" in db_entry.content
        assert "<strong>Bold item</strong>" in db_entry.content

        # Plain text format + Idempotency-Key header
        text_resp = await client.post(
            f"/api/ingest/feeds/{feed1_id}/entries",
            json={
                "title": "Plain Alert",
                "content": "Line 1\nLine 2\n\nSecond <tag> paragraph",
                "content_format": "text",
            },
            headers={**headers, "Idempotency-Key": "alert-key-1"},
        )
        assert text_resp.status_code == 201
        text_entry = await db_session.get(Entry, text_resp.json()["entry_id"])
        assert text_entry is not None
        assert text_entry.content == "<p>Line 1<br/>Line 2</p>\n<p>Second &lt;tag&gt; paragraph</p>"

        # Batch ingest + retention_max_entries=10 enforcement
        batch_entries = [
            {
                "title": f"Batch Item {i}",
                "content": f"<p>Body {i}</p>",
                "external_id": f"batch-{i}",
                "published_at": datetime(2026, 12, 1, i, 0, tzinfo=UTC).isoformat(),
            }
            for i in range(12)
        ]
        batch_resp = await client.post(
            f"/api/ingest/feeds/{feed1_id}/entries/batch",
            json={"entries": batch_entries},
            headers=headers,
        )
        assert batch_resp.status_code == 200
        batch_data = batch_resp.json()
        assert batch_data["created"] == 12

        remaining = (await db_session.scalars(select(Entry).where(Entry.feed_id == feed1_id))).all()
        assert len(remaining) == 10

        # Delete one entry
        target_id = remaining[0].id
        del_entry = await client.delete(
            f"/api/ingest/feeds/{feed1_id}/entries/{target_id}",
            headers=headers,
        )
        assert del_entry.status_code == 204
        assert await db_session.get(Entry, target_id) is None

        # Programmatic virtual feed management via feeds:manage scope
        manage_token = (
            await client.post(
                "/api/tokens",
                json={"name": "Manager", "scopes": ["feeds:manage", "feeds:ingest"]},
                headers=auth_headers,
            )
        ).json()["token"]
        manage_headers = {"Authorization": f"Bearer {manage_token}"}
        created_by_bot = await client.post(
            "/api/ingest/feeds",
            json={"title": "Bot Created Feed"},
            headers=manage_headers,
        )
        assert created_by_bot.status_code == 201
        bot_feed_id = created_by_bot.json()["feed_id"]
        del_bot_feed = await client.delete(
            f"/api/ingest/feeds/{bot_feed_id}",
            headers=manage_headers,
        )
        assert del_bot_feed.status_code == 204


class TestMCPVirtualFeedsAndScopes:
    """Test MCP token verification and virtual feed MCP tools."""

    @pytest.mark.asyncio
    async def test_mcp_verifier_and_tools_enforce_scopes(self, mcp_db_session: AsyncSession):
        user_service = UserService(mcp_db_session)
        user = await user_service.create_user(
            UserCreate(email="mcp-vf@example.com", name="MCP User", password="McpPassword123")
        )
        await mcp_db_session.commit()

        try:
            # Create one RSS feed and one virtual feed
            rss = Feed(url="https://mcp-vf.example/rss.xml", title="Private RSS", status="active")
            mcp_db_session.add(rss)
            await mcp_db_session.flush()
            mcp_db_session.add(Subscription(user_id=user.id, feed_id=rss.id))
            await mcp_db_session.commit()

            token_service = APITokenService(mcp_db_session)
            # Pure extension token must be rejected by MCP verifier
            ext_only = await token_service.create_token(
                user.id, "Ext Only", scopes=["extension:write"]
            )
            verifier = APITokenVerifier()
            assert await verifier.verify_token(ext_only.token) is None

            # Manage + ingest token can create a virtual feed via MCP
            agent_token = await token_service.create_token(
                user.id, "Agent", scopes=["feeds:manage", "feeds:ingest"]
            )
            verified_agent = await verifier.verify_token(agent_token.token)
            assert verified_agent is not None
            auth_context_var.set(AuthenticatedUser(verified_agent))

            # Without mcp:read, search/get/list_by_date are rejected
            assert "mcp:read" in (await search_entries(None, "hello"))[0]["error"]  # type: ignore[arg-type,operator]
            assert "mcp:read" in (await get_entry(None, "any-id"))["error"]  # type: ignore[arg-type,operator]
            assert (
                "mcp:read"
                in (
                    await list_entries_by_date(None, "2026-01-01", "2026-01-02")  # type: ignore[arg-type]
                )[0]["error"]
            )  # type: ignore[operator]

            created = await create_virtual_feed(
                None,  # type: ignore[arg-type]
                title="MCP Agent Briefings",
                description="Pushed over MCP",
                default_author="Claude",
            )
            assert "error" not in created
            vf_id = created["feed_id"]
            assert isinstance(vf_id, str)

            # Ingest-only list_subscriptions exposes ONLY the virtual feed, not Private RSS
            subs = await list_subscriptions(None)  # type: ignore[arg-type]
            assert len(subs) == 1
            assert subs[0]["feed_id"] == vf_id
            assert subs[0]["source_type"] == FeedSourceType.VIRTUAL.value

            # Push entry via MCP (default HTML format)
            pushed = await push_to_virtual_feed(
                None,  # type: ignore[arg-type]
                feed_id=vf_id,
                title="Morning Briefing",
                content="<p>All systems green</p>",
                external_id="briefing-1",
            )
            assert pushed["status"] == "created"
            assert pushed["feed_id"] == vf_id

            # Feed-restricted token can push without feed_id and cannot access other feeds
            restricted_token = await token_service.create_token(
                user.id,
                "Single Feed Agent",
                scopes=["feeds:ingest"],
                scoped_feed_ids=[vf_id],
            )
            verified_restricted = await verifier.verify_token(restricted_token.token)
            assert verified_restricted is not None
            auth_context_var.set(AuthenticatedUser(verified_restricted))

            pushed_md = await push_to_virtual_feed(
                None,  # type: ignore[arg-type]
                title="Auto-targeted Markdown",
                content="**Done**",
                content_format="markdown",
            )
            assert pushed_md["status"] == "created"
            assert pushed_md["feed_id"] == vf_id

            # Cannot create virtual feeds without feeds:manage
            denied_create = await create_virtual_feed(None, title="Nope")  # type: ignore[arg-type]
            assert "feeds:manage" in str(denied_create.get("error", ""))

            # Token with mcp:read sees both RSS and virtual feeds
            auth_context_var.set(
                AuthenticatedUser(
                    AccessToken(
                        token="read-tok",
                        client_id="glean-mcp",
                        scopes=[f"user:{user.id}", "scope:mcp:read"],
                    )
                )
            )
            all_subs = await list_subscriptions(None)  # type: ignore[arg-type]
            assert {sub["feed_title"] for sub in all_subs} == {"Private RSS", "MCP Agent Briefings"}
        finally:
            # Clean up committed rows so subsequent tests see an empty database
            for row in (
                await mcp_db_session.scalars(
                    select(Feed).where(
                        (Feed.url == "https://mcp-vf.example/rss.xml")
                        | (Feed.owner_user_id == user.id)
                    )
                )
            ).all():
                await mcp_db_session.delete(row)
            db_user = await mcp_db_session.get(User, user.id)
            if db_user is not None:
                await mcp_db_session.delete(db_user)
            await mcp_db_session.commit()


@pytest.mark.asyncio
async def test_upsert_clears_stale_classification_and_embedding_metadata(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_headers: dict[str, str],
    test_mock_redis,
) -> None:
    """Upserting an entry clears stale metadata and schedules vector deletion when skipping embedding."""
    from glean_database.models import VectorCleanupPending

    created = await client.post(
        "/api/feeds/virtual",
        headers=auth_headers,
        json={"title": "Classifier Reset Feed", "ingest_config": {"skip_classification": False}},
    )
    assert created.status_code == 201
    feed_id = created.json()["feed_id"]

    tok_resp = await client.post(
        "/api/tokens",
        headers=auth_headers,
        json={"name": "Upsert Tok", "scopes": ["feeds:ingest"], "scoped_feed_ids": [feed_id]},
    )
    assert tok_resp.status_code == 201
    ingest_headers = {"Authorization": f"Bearer {tok_resp.json()['token']}"}

    first = await client.post(
        f"/api/ingest/feeds/{feed_id}/entries",
        headers=ingest_headers,
        json={
            "external_id": "classified-1",
            "title": "Old Promo",
            "content": "<p>Buy now</p>",
        },
    )
    assert first.status_code == 201
    entry_id = first.json()["entry_id"]

    entry = await db_session.get(Entry, entry_id)
    assert entry is not None
    entry.classification_status = "done"
    entry.classification_result = {"content": {"label": "advertisement", "confidence": 0.99}}
    entry.classified_at = datetime.now(UTC)
    entry.embedding_status = "done"
    entry.embedding_at = datetime.now(UTC)
    entry.word_count = 42
    await db_session.commit()

    # Disable classification and embedding for the feed, then replace the entry via upsert
    patch_resp = await client.patch(
        f"/api/feeds/virtual/{feed_id}",
        headers=auth_headers,
        json={"ingest_config": {"skip_classification": True, "enable_embedding": False}},
    )
    assert patch_resp.status_code == 200
    test_mock_redis.enqueued_jobs.clear()

    updated = await client.post(
        f"/api/ingest/feeds/{feed_id}/entries",
        headers=ingest_headers,
        json={
            "external_id": "classified-1",
            "title": "Replacement Briefing",
            "content": "<p>Important operational report</p>",
            "upsert": True,
        },
    )
    assert updated.status_code == 200
    assert updated.json()["status"] == "updated"

    await db_session.refresh(entry)
    assert entry.classification_status == "skipped"
    assert entry.classification_result is None
    assert entry.classified_at is None
    assert entry.embedding_status == "skipped"
    assert entry.embedding_at is None
    assert entry.word_count is None

    pending_cleanup = await db_session.get(VectorCleanupPending, entry_id)
    assert pending_cleanup is not None
    assert pending_cleanup.feed_id == feed_id
    assert ("cleanup_orphan_embeddings", (feed_id, [entry_id])) in test_mock_redis.enqueued_jobs

    # Re-enabling embedding and upserting clears the pending vector cleanup row
    re_enable = await client.patch(
        f"/api/feeds/virtual/{feed_id}",
        headers=auth_headers,
        json={"ingest_config": {"skip_classification": True, "enable_embedding": True}},
    )
    assert re_enable.status_code == 200
    re_upserted = await client.post(
        f"/api/ingest/feeds/{feed_id}/entries",
        headers=ingest_headers,
        json={
            "external_id": "classified-1",
            "title": "Re-embedded Briefing",
            "content": "<p>Now searchable again</p>",
            "upsert": True,
        },
    )
    assert re_upserted.status_code == 200
    db_session.expire_all()
    assert await db_session.get(VectorCleanupPending, entry_id) is None


@pytest.mark.asyncio
async def test_fetch_public_article_preserves_virtual_feed_embedding_opt_out(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_headers: dict[str, str],
    test_mock_redis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Public fulltext extraction must not reset or queue opted-out virtual feed entries."""
    from glean_worker.tasks import article_fetch

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    created = await client.post(
        "/api/feeds/virtual",
        headers=auth_headers,
        json={
            "title": "No Embed Fulltext Feed",
            "ingest_config": {"enable_embedding": False, "auto_fetch_fulltext": True},
        },
    )
    assert created.status_code == 201
    feed_id = created.json()["feed_id"]

    tok_resp = await client.post(
        "/api/tokens",
        headers=auth_headers,
        json={"name": "Fulltext Tok", "scopes": ["feeds:ingest"], "scoped_feed_ids": [feed_id]},
    )
    assert tok_resp.status_code == 201
    ingest_headers = {"Authorization": f"Bearer {tok_resp.json()['token']}"}

    pushed = await client.post(
        f"/api/ingest/feeds/{feed_id}/entries",
        headers=ingest_headers,
        json={
            "external_id": "link-only-1",
            "title": "Link Story",
            "url": "https://example.com/virtual-fulltext",
        },
    )
    assert pushed.status_code == 201
    entry_id = pushed.json()["entry_id"]

    test_mock_redis.enqueued_jobs.clear()
    monkeypatch.setenv("GLEAN_FIRECRAWL_URL", "http://firecrawl:3002")
    monkeypatch.setattr(article_fetch, "get_session_context", session_context)
    fulltext = "<p>Extracted full article body that is much longer than the empty initial body.</p>"
    from glean_rss import FetchedPage

    monkeypatch.setattr(
        article_fetch,
        "fetch_page_content",
        AsyncMock(
            return_value=FetchedPage(
                url="https://example.com/virtual-fulltext",
                content=fulltext,
                source="firecrawl",
            )
        ),
    )

    await article_fetch.fetch_public_article({"redis": test_mock_redis}, entry_id)

    entry = await db_session.get(Entry, entry_id)
    assert entry is not None
    assert entry.content == fulltext
    assert entry.fulltext_source == "firecrawl"
    assert entry.embedding_status == "skipped"
    assert not any(job[0] == "generate_entry_embedding" for job in test_mock_redis.enqueued_jobs)


@pytest.mark.asyncio
async def test_bulk_reclassify_and_jev_worker_preserve_virtual_feed_opt_out(
    client: AsyncClient,
    db_session: AsyncSession,
    admin_headers: dict[str, str],
    test_user: User,
    test_mock_redis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Admin reclassification and JEV worker must not classify opted-out virtual feeds."""
    from glean_core.schemas.systemone import SystemOneConfig
    from glean_core.services import TypedConfigService
    from glean_database.models import virtual_feed_url
    from glean_worker.tasks import jev_classification

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    rss_feed = Feed(url="https://reclassify-rss.example/feed.xml", title="RSS Feed")
    vf_default = Feed(
        url=virtual_feed_url("vf-reclassify-default"),
        source_type=FeedSourceType.VIRTUAL.value,
        owner_user_id=test_user.id,
        title="Default Opted-Out Virtual Feed",
        ingest_config=None,
    )
    vf_skipped = Feed(
        url=virtual_feed_url("vf-reclassify-skipped"),
        source_type=FeedSourceType.VIRTUAL.value,
        owner_user_id=test_user.id,
        title="Explicit Opted-Out Virtual Feed",
        ingest_config={"skip_classification": True},
    )
    vf_enabled = Feed(
        url=virtual_feed_url("vf-reclassify-enabled"),
        source_type=FeedSourceType.VIRTUAL.value,
        owner_user_id=test_user.id,
        title="Opted-In Virtual Feed",
        ingest_config={"skip_classification": False},
    )
    db_session.add_all([rss_feed, vf_default, vf_skipped, vf_enabled])
    await db_session.flush()

    rss_entry = Entry(
        feed_id=rss_feed.id,
        url="https://reclassify-rss.example/1",
        title="RSS Story",
        content="<p>Story</p>",
        classification_status="done",
    )
    vf_default_entry = Entry(
        feed_id=vf_default.id,
        url="",
        title="Default Virtual Log",
        content="<p>Internal note</p>",
        classification_status="skipped",
    )
    vf_skipped_entry = Entry(
        feed_id=vf_skipped.id,
        url="",
        title="Explicit Virtual Log",
        content="<p>Internal log</p>",
        classification_status="skipped",
    )
    vf_enabled_entry = Entry(
        feed_id=vf_enabled.id,
        url="",
        title="Enabled Virtual Briefing",
        content="<p>Briefing</p>",
        classification_status="done",
    )
    db_session.add_all([rss_entry, vf_default_entry, vf_skipped_entry, vf_enabled_entry])
    await TypedConfigService(db_session).set(
        SystemOneConfig,
        SystemOneConfig(
            enabled=True,
            provider="jev",
            provider_api_keys={"jev": "sk-test-key"},
        ),
    )
    await db_session.commit()

    resp = await client.post("/api/admin/classification/reclassify", headers=admin_headers)
    assert resp.status_code == 200

    for row in (rss_entry, vf_default_entry, vf_skipped_entry, vf_enabled_entry):
        await db_session.refresh(row)

    assert rss_entry.classification_status == "pending"
    assert vf_enabled_entry.classification_status == "pending"
    assert vf_default_entry.classification_status == "skipped"
    assert vf_skipped_entry.classification_status == "skipped"

    # Even if an opted-out entry is manually left pending, worker enqueue and execution skip it
    vf_skipped_entry.classification_status = "pending"
    await db_session.commit()

    test_mock_redis.enqueued_jobs.clear()
    monkeypatch.setattr(jev_classification, "get_session_context", session_context)
    classify_mock = AsyncMock()
    monkeypatch.setattr(jev_classification, "classify_text", classify_mock)

    queued = await jev_classification.enqueue_jev_classifications({"redis": test_mock_redis})
    queued_ids = {
        args[0] for name, args in test_mock_redis.enqueued_jobs if name == "classify_entry"
    }
    assert queued["queued"] >= 2
    assert {rss_entry.id, vf_enabled_entry.id}.issubset(queued_ids)
    assert vf_default_entry.id not in queued_ids
    assert vf_skipped_entry.id not in queued_ids

    direct = await jev_classification.classify_entry({}, vf_skipped_entry.id)
    assert direct == {"status": "skipped"}
    classify_mock.assert_not_awaited()
    await db_session.refresh(vf_skipped_entry)
    assert vf_skipped_entry.classification_status == "skipped"


@pytest.mark.asyncio
async def test_classify_entry_discards_stale_result_after_inflight_upsert(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An in-flight classification must not overwrite an entry replaced via upsert."""
    from glean_core.schemas.systemone import (
        ContentClassification,
        EntryClassification,
        SystemOneConfig,
    )
    from glean_core.services import TypedConfigService
    from glean_worker.tasks import jev_classification

    @asynccontextmanager
    async def session_context():
        yield db_session
        await db_session.commit()

    await TypedConfigService(db_session).set(
        SystemOneConfig,
        SystemOneConfig(
            enabled=True,
            provider="jev",
            provider_api_keys={"jev": "sk-test-key"},
        ),
    )
    await db_session.commit()

    created = await client.post(
        "/api/feeds/virtual",
        headers=auth_headers,
        json={"title": "Inflight Classify Feed", "ingest_config": {"skip_classification": False}},
    )
    assert created.status_code == 201
    feed_id = created.json()["feed_id"]

    tok_resp = await client.post(
        "/api/tokens",
        headers=auth_headers,
        json={"name": "Inflight Tok", "scopes": ["feeds:ingest"], "scoped_feed_ids": [feed_id]},
    )
    assert tok_resp.status_code == 201
    ingest_headers = {"Authorization": f"Bearer {tok_resp.json()['token']}"}

    first = await client.post(
        f"/api/ingest/feeds/{feed_id}/entries",
        headers=ingest_headers,
        json={
            "external_id": "inflight-1",
            "title": "Original Ad Copy",
            "content": "<p>Buy widgets now</p>",
        },
    )
    assert first.status_code == 201
    entry_id = first.json()["entry_id"]

    async def fake_classify(_config, _text, _title, _url):
        # Replace the entry while classification is in flight
        replaced = await client.post(
            f"/api/ingest/feeds/{feed_id}/entries",
            headers=ingest_headers,
            json={
                "external_id": "inflight-1",
                "title": "Replacement Research Brief",
                "content": "<p>Updated technical analysis</p>",
                "upsert": True,
            },
        )
        assert replaced.status_code == 200
        return EntryClassification(
            label="ai",
            score=0.95,
            model_id="jev-test",
            provider="jev",
            content=ContentClassification(label="ad", name="Advertisement", confidence=0.99),
        )

    monkeypatch.setattr(jev_classification, "get_session_context", session_context)
    monkeypatch.setattr(jev_classification, "classify_text", fake_classify)

    outcome = await jev_classification.classify_entry({}, entry_id)
    assert outcome == {"status": "stale"}

    entry = await db_session.get(Entry, entry_id)
    assert entry is not None
    assert entry.title == "Replacement Research Brief"
    assert entry.classification_status == "pending"
    assert entry.classification_result is None
    assert entry.classified_at is None


@pytest.mark.asyncio
async def test_deleting_virtual_feed_tolerates_already_staged_vector_cleanup(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_headers: dict[str, str],
    admin_headers: dict[str, str],
) -> None:
    """User and admin feed deletions must succeed when entries already have pending vector cleanup."""
    from glean_database.models import VectorCleanupPending

    async def _create_feed_with_staged_cleanup(title: str) -> tuple[str, str, str]:
        created = await client.post(
            "/api/feeds/virtual",
            headers=auth_headers,
            json={"title": title, "ingest_config": {"enable_embedding": True}},
        )
        assert created.status_code == 201
        sub_id = created.json()["id"]
        feed_id = created.json()["feed_id"]

        tok_resp = await client.post(
            "/api/tokens",
            headers=auth_headers,
            json={"name": f"{title} Tok", "scopes": ["feeds:ingest"], "scoped_feed_ids": [feed_id]},
        )
        assert tok_resp.status_code == 201
        ingest_headers = {"Authorization": f"Bearer {tok_resp.json()['token']}"}

        first = await client.post(
            f"/api/ingest/feeds/{feed_id}/entries",
            headers=ingest_headers,
            json={"external_id": "staged-1", "title": "Initial", "content": "<p>Body</p>"},
        )
        assert first.status_code == 201
        entry_id = first.json()["entry_id"]

        patch = await client.patch(
            f"/api/feeds/virtual/{feed_id}",
            headers=auth_headers,
            json={"ingest_config": {"enable_embedding": False}},
        )
        assert patch.status_code == 200

        upserted = await client.post(
            f"/api/ingest/feeds/{feed_id}/entries",
            headers=ingest_headers,
            json={
                "external_id": "staged-1",
                "title": "Updated",
                "content": "<p>New Body</p>",
                "upsert": True,
            },
        )
        assert upserted.status_code == 200
        assert await db_session.get(VectorCleanupPending, entry_id) is not None
        return sub_id, feed_id, entry_id

    sub_id_1, feed_id_1, entry_id_1 = await _create_feed_with_staged_cleanup("User Delete Feed")
    del_user_resp = await client.delete(f"/api/feeds/{sub_id_1}", headers=auth_headers)
    assert del_user_resp.status_code == 204
    db_session.expire_all()
    assert await db_session.get(Feed, feed_id_1) is None
    assert await db_session.get(VectorCleanupPending, entry_id_1) is not None

    _, feed_id_2, entry_id_2 = await _create_feed_with_staged_cleanup("Admin Delete Feed")
    del_admin_resp = await client.delete(f"/api/admin/feeds/{feed_id_2}", headers=admin_headers)
    assert del_admin_resp.status_code == 204
    db_session.expire_all()
    assert await db_session.get(Feed, feed_id_2) is None
    assert await db_session.get(VectorCleanupPending, entry_id_2) is not None


@pytest.mark.asyncio
async def test_virtual_feed_settings_update_changes_sync_etag(
    client: AsyncClient,
    auth_headers: dict[str, str],
) -> None:
    """Updating description or ingest_config on a virtual feed must invalidate the sync ETag."""
    created = await client.post(
        "/api/feeds/virtual",
        headers=auth_headers,
        json={"title": "ETag Virtual Feed", "description": "v1"},
    )
    assert created.status_code == 201
    feed_id = created.json()["feed_id"]

    sync_1 = await client.get("/api/feeds/sync/all", headers=auth_headers)
    assert sync_1.status_code == 200
    etag_1 = sync_1.headers["etag"]

    # Updating only description must invalidate the ETag
    patch_desc = await client.patch(
        f"/api/feeds/virtual/{feed_id}",
        headers=auth_headers,
        json={"description": "v2"},
    )
    assert patch_desc.status_code == 200

    sync_2 = await client.get(
        "/api/feeds/sync/all",
        headers={**auth_headers, "If-None-Match": etag_1},
    )
    assert sync_2.status_code == 200
    etag_2 = sync_2.headers["etag"]
    assert etag_2 != etag_1

    # Updating only ingest_config must invalidate the ETag
    patch_cfg = await client.patch(
        f"/api/feeds/virtual/{feed_id}",
        headers=auth_headers,
        json={"ingest_config": {"enable_embedding": False, "skip_classification": False}},
    )
    assert patch_cfg.status_code == 200

    sync_3 = await client.get(
        "/api/feeds/sync/all",
        headers={**auth_headers, "If-None-Match": etag_2},
    )
    assert sync_3.status_code == 200
    assert sync_3.headers["etag"] != etag_2


@pytest.mark.asyncio
async def test_concurrent_guid_collision_honors_upsert(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_headers: dict[str, str],
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A losing concurrent insert on the same (feed_id, guid) must honor upsert=True."""
    from glean_core.schemas.ingest import IngestEntryRequest
    from glean_core.services.ingest_service import FeedIngestService

    created = await client.post(
        "/api/feeds/virtual",
        headers=auth_headers,
        json={"title": "Concurrent Upsert Feed"},
    )
    assert created.status_code == 201
    feed_id = created.json()["feed_id"]

    service = FeedIngestService(db_session)
    winner = await service.ingest_entry(
        feed_id,
        test_user.id,
        IngestEntryRequest(
            external_id="race-1",
            title="Winner Title",
            content="<p>Winner body</p>",
        ),
    )
    assert winner.status == "created"

    # Simulate a concurrent request whose initial lookup missed the uncommitted row
    # and therefore hit uq_feed_guid during INSERT.
    original_scalar = db_session.scalar
    miss_once = {"remaining": True}

    async def miss_first_entry_lookup(stmt, *args, **kwargs):
        if miss_once["remaining"] and "FROM entries" in str(stmt):
            miss_once["remaining"] = False
            return None
        return await original_scalar(stmt, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalar", miss_first_entry_lookup)
    updated = await service.ingest_entry(
        feed_id,
        test_user.id,
        IngestEntryRequest(
            external_id="race-1",
            title="Concurrent Upsert Winner",
            content="<p>Replaced body</p>",
            upsert=True,
        ),
    )
    assert updated.status == "updated"
    assert updated.entry_id == winner.entry_id
    assert updated.title == "Concurrent Upsert Winner"

    entry = await db_session.get(Entry, winner.entry_id)
    assert entry is not None
    assert entry.title == "Concurrent Upsert Winner"
    assert entry.content == "<p>Replaced body</p>"

    # Without upsert=True, a concurrent collision still returns duplicate
    miss_once["remaining"] = True
    dup = await service.ingest_entry(
        feed_id,
        test_user.id,
        IngestEntryRequest(
            external_id="race-1",
            title="Ignored Duplicate",
            content="<p>Ignored</p>",
            upsert=False,
        ),
    )
    assert dup.status == "duplicate"
    assert dup.entry_id == winner.entry_id
    await db_session.refresh(entry)
    assert entry.title == "Concurrent Upsert Winner"
