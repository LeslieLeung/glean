"""Exercise reader sync against PostgreSQL through the public protocol URLs."""

import hashlib
from datetime import UTC, datetime, timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from glean_core.services import APITokenService
from glean_database.models import (
    Bookmark,
    Entry,
    Feed,
    Folder,
    ReaderRecommendation,
    Subscription,
    User,
    UserEntry,
)

FEVER = "/api/fever/"
GOOGLE = "/api/greader.php"
READER = f"{GOOGLE}/reader/api/0"
READ = "user/-/state/com.google/read"
STARRED = "user/-/state/com.google/starred"


@pytest.fixture
async def collection(db_session: AsyncSession, test_user: User):
    root = Folder(user_id=test_user.id, name="News", type="feed")
    public = Feed(url="https://example.com/feed", title="Example")
    private = Feed(url="https://private.example/feed")
    other_user = User(email="other@example.com")
    db_session.add_all([root, public, private, other_user])
    await db_session.flush()
    child = Folder(user_id=test_user.id, name="Tech", type="feed", parent_id=root.id)
    db_session.add(child)
    await db_session.flush()
    sub = Subscription(user_id=test_user.id, feed_id=public.id, folder_id=child.id)
    other_sub = Subscription(user_id=other_user.id, feed_id=private.id)
    articles = [
        Entry(
            feed_id=public.id,
            title=f"Article {i}",
            url=f"https://example.com/{i}",
            published_at=datetime.now(UTC) - timedelta(days=3, minutes=i),
            content="<p>Safe</p><script>alert(1)</script>",
        )
        for i in range(3)
    ]
    hidden = Entry(feed_id=private.id, title="Hidden", url="https://private.example/article")
    db_session.add_all([sub, other_sub, *articles, hidden])
    await db_session.flush()
    await db_session.commit()
    return root, public, articles, hidden, other_user


def fever_key(email: str, token: str) -> str:
    return hashlib.md5(f"{email}:{token}".encode(), usedforsecurity=False).hexdigest()


async def google_headers(client: AsyncClient, email: str, token: str) -> dict[str, str]:
    response = await client.post(
        f"{GOOGLE}/accounts/ClientLogin", data={"Email": email, "Passwd": token}
    )
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    auth = dict(line.split("=", 1) for line in response.text.splitlines())
    assert auth["Auth"] != token
    return {"Authorization": f"GoogleLogin auth={auth['Auth']}"}


async def test_fever_incremental_sync_and_smart_state(
    client: AsyncClient, db_session: AsyncSession, test_user: User, collection
):
    root, feed, entries, hidden, _ = collection
    tokens = APITokenService(db_session)
    token = await tokens.create_token(test_user.id, "mobile")
    assert test_user.email
    key = fever_key(test_user.email, token.token)

    assert (await client.post(FEVER, data={"api_key": token.token})).json()["auth"] == 0
    assert (await client.post(f"{FEVER}?api_key={key}")).json()["auth"] == 0
    response = await client.post(f"{FEVER}?api&feeds&groups&items", data={"api_key": key})
    assert response.status_code == 200
    result = response.json()
    assert result["total_items"] == 3
    assert result["feeds"][1]["id"] == feed.reader_id
    assert {"id": 1, "title": "Smart"} in result["groups"]
    assert {"group_id": root.reader_id, "feed_ids": str(feed.reader_id)} in result["feeds_groups"]
    assert result["items"][0]["html"] == "<p>Safe</p>"

    # A preference change should publish old articles beyond the previous Fever cursor.
    db_session.add_all(
        UserEntry(user_id=test_user.id, entry_id=entry.id, is_liked=True) for entry in entries
    )
    await db_session.commit()
    response = await client.post(
        f"{FEVER}?items&since_id={entries[-1].reader_id}", data={"api_key": key}
    )
    assert response.status_code == 200
    smart = response.json()["items"]
    assert len(smart) == 3
    assert all(item["feed_id"] == 1 and item["id"] > hidden.reader_id for item in smart)
    smart_id = smart[0]["id"]
    smart_row = await db_session.scalar(
        select(ReaderRecommendation).where(ReaderRecommendation.reader_id == smart_id)
    )
    assert smart_row is not None
    original = next(entry for entry in entries if entry.id == smart_row.entry_id)
    for action in ("read", "saved", "saved"):
        assert (
            await client.post(
                FEVER, data={"api_key": key, "mark": "item", "as": action, "id": str(smart_id)}
            )
        ).json()["auth"] == 1

    result = (
        await client.post(
            f"{FEVER}?items&unread_item_ids&saved_item_ids&with_ids={original.reader_id},{smart_id},{hidden.reader_id}",
            data={"api_key": key},
        )
    ).json()
    assert {item["id"] for item in result["items"]} == {original.reader_id, smart_id}
    assert all(item["is_read"] == item["is_saved"] == 1 for item in result["items"])
    assert str(smart_id) not in result["unread_item_ids"].split(",")
    assert {int(i) for i in result["saved_item_ids"].split(",")} == {original.reader_id, smart_id}

    # Google Reader sees the same persisted recommendations and alias state.
    headers = await google_headers(client, test_user.email, token.token)
    smart_response = await client.get(f"{READER}/stream/contents/feed/1", headers=headers)
    assert smart_response.status_code == 200
    smart_items = smart_response.json()["items"]
    assert len(smart_items) == 3
    starred = next(item for item in smart_items if item["id"].endswith(f"/{smart_id:016x}"))
    assert starred["origin"]["streamId"] == "feed/1"
    assert {READ, STARRED, "user/-/label/Smart"} <= set(starred["categories"])

    await tokens.revoke_token(token.id, test_user.id)
    assert (await client.post(FEVER, data={"api_key": key})).json()["auth"] == 0


async def test_google_reader_pagination_and_bulk_state(
    client: AsyncClient, db_session: AsyncSession, test_user: User, collection
):
    _, feed, entries, hidden, other_user = collection
    tokens = APITokenService(db_session)
    token = await tokens.create_token(test_user.id, "mobile")
    assert test_user.email
    assert (
        await client.post(
            f"{GOOGLE}/accounts/ClientLogin",
            data={"Email": other_user.email, "Passwd": token.token},
        )
    ).status_code == 403
    headers = await google_headers(client, test_user.email, token.token)
    assert (await client.get(f"{READER}/user-info", headers=headers)).json()[
        "userId"
    ] == test_user.id
    subs = (await client.get(f"{READER}/subscription/list", headers=headers)).json()[
        "subscriptions"
    ]
    assert subs[0]["categories"] == [{"id": "user/-/label/Smart", "label": "Smart"}]
    stream_id = subs[1]["categories"][0]["id"]
    assert stream_id == "user/-/label/News / Tech"
    tags = (await client.get(f"{READER}/tag/list", headers=headers)).json()["tags"]
    assert {"id": stream_id, "type": "folder"} in tags
    counts = (await client.get(f"{READER}/unread-count", headers=headers)).json()["unreadcounts"]
    assert next(count for count in counts if count["id"] == stream_id)["count"] == 3

    params = {"s": stream_id, "xt": READ, "n": 2}
    first = (await client.get(f"{READER}/stream/items/ids", params=params, headers=headers)).json()
    second = (
        await client.get(
            f"{READER}/stream/items/ids",
            params={**params, "c": first["continuation"]},
            headers=headers,
        )
    ).json()
    ids = [item["id"] for item in first["itemRefs"] + second["itemRefs"]]
    assert ids == [str(entry.reader_id) for entry in reversed(entries)]
    assert "continuation" not in second
    contents = await client.post(
        f"{READER}/stream/items/contents",
        data={"i": [*ids, str(hidden.reader_id)]},
        headers=headers,
    )
    items = contents.json()["items"]
    assert len(items) == 3
    assert items[-1]["summary"]["content"] == "<p>Safe</p>"
    assert items[0]["origin"]["streamId"] == f"feed/{feed.reader_id}"
    action_token = (await client.get(f"{READER}/token", headers=headers)).text
    assert len(action_token) == 57
    edit = await client.post(
        f"{READER}/edit-tag",
        data={
            "i": [item["id"] for item in items] + [str(hidden.reader_id)],
            "a": [READ, STARRED],
            "T": action_token,
        },
        headers=headers,
    )
    assert edit.text == "OK"
    states = (
        await db_session.scalars(select(UserEntry).where(UserEntry.user_id == test_user.id))
    ).all()
    assert {state.entry_id for state in states if state.is_read} == {entry.id for entry in entries}
    stars = (
        await db_session.scalars(select(Bookmark).where(Bookmark.user_id == test_user.id))
    ).all()
    assert {star.entry_id for star in stars} == {entry.id for entry in entries}
    assert (await client.get(f"{READER}/stream/items/ids", params=params, headers=headers)).json()[
        "itemRefs"
    ] == []
    await client.post(
        f"{READER}/edit-tag", data={"i": ids[0], "r": [READ, STARRED]}, headers=headers
    )
    unread_state = next(state for state in states if state.entry_id == entries[-1].id)
    await db_session.refresh(unread_state)
    assert unread_state.manual_unread and not unread_state.is_read
    assert (
        len(
            (await client.get(f"{READER}/stream/items/ids", params=params, headers=headers)).json()[
                "itemRefs"
            ]
        )
        == 1
    )
    assert (
        await client.post(
            f"{READER}/mark-all-as-read",
            data={"s": stream_id, "ts": str(int(datetime.now(UTC).timestamp() * 1_000_000))},
            headers=headers,
        )
    ).text == "OK"
    assert (await client.get(f"{READER}/stream/items/ids", params=params, headers=headers)).json()[
        "itemRefs"
    ] == []
    await db_session.refresh(unread_state)
    assert unread_state.is_read and not unread_state.manual_unread

    duplicate_feed = Feed(url="https://duplicate.example/feed")
    db_session.add(duplicate_feed)
    await db_session.flush()
    duplicate = Entry(feed_id=duplicate_feed.id, url=entries[0].url, title="Same article")
    db_session.add_all([duplicate, Subscription(user_id=test_user.id, feed_id=duplicate_feed.id)])
    await db_session.commit()
    duplicate_id = str(duplicate.reader_id)
    duplicate_response = await client.post(
        f"{READER}/stream/items/contents", data={"i": duplicate_id}, headers=headers
    )
    assert {READ, STARRED} <= set(duplicate_response.json()["items"][0]["categories"])
    await client.post(
        f"{READER}/edit-tag", data={"i": duplicate_id, "r": [READ, STARRED]}, headers=headers
    )
    original_response = await client.post(
        f"{READER}/stream/items/contents", data={"i": str(entries[0].reader_id)}, headers=headers
    )
    assert not {READ, STARRED}.intersection(original_response.json()["items"][0]["categories"])

    await tokens.revoke_token(token.id, test_user.id)
    assert (await client.get(f"{READER}/subscription/list", headers=headers)).status_code == 401


async def test_smart_scan_advances_past_nonqualifying_entries(
    client: AsyncClient, db_session: AsyncSession, test_user: User, collection, monkeypatch
):
    monkeypatch.setattr("glean_api.reader_sync.SMART_CANDIDATE_LIMIT", 2)
    _, _, (oldest, _, newest), _, _ = collection
    db_session.add(UserEntry(user_id=test_user.id, entry_id=oldest.id, is_liked=True))
    await db_session.commit()

    token = await APITokenService(db_session).create_token(test_user.id, "mobile")
    assert test_user.email
    key = fever_key(test_user.email, token.token)
    first = await client.post(f"{FEVER}?items&feed_id=1", data={"api_key": key})
    assert first.json()["items"] == []

    headers = await google_headers(client, test_user.email, token.token)
    second = await client.get(f"{READER}/stream/contents/feed/1", headers=headers)
    assert [item["title"] for item in second.json()["items"]] == [oldest.title]

    db_session.add(UserEntry(user_id=test_user.id, entry_id=newest.id, is_liked=True))
    await db_session.commit()
    third = await client.post(f"{FEVER}?items&feed_id=1", data={"api_key": key})
    assert {item["title"] for item in third.json()["items"]} == {oldest.title, newest.title}
