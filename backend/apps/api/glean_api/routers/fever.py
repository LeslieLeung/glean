"""Fever v3 JSON synchronization."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import false, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import QueryParams

from glean_api.dependencies import get_api_token_service, get_ranking_vector_client
from glean_api.reader_sync import (
    SMART_ID,
    SMART_TITLE,
    ReaderStream,
    ReaderSync,
    positive_id,
    protocol_time,
)
from glean_core.services import APITokenService
from glean_database.models import Entry
from glean_database.session import get_session
from glean_rss import sanitize_url

router = APIRouter()


@router.post("/fever", name="fever")
@router.post("/fever/", name="fever_slash", include_in_schema=False)
@router.post("/fever.php", name="fever_php", include_in_schema=False)
async def fever(
    request: Request,
    response: Response,
    session: Annotated[AsyncSession, Depends(get_session)],
    tokens: Annotated[APITokenService, Depends(get_api_token_service)],
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with request.form(max_files=0, max_fields=100) as form:
        key = form.get("api_key")
        token = await tokens.verify_fever_key(key) if isinstance(key, str) else None
        if token is None:
            return {"api_version": 3, "auth": 0, "last_refreshed_on_time": 0}

        # Clients may send flags and selectors in either the query or POST body.
        params = QueryParams(
            list(request.query_params.multi_items())
            + [(k, v) for k, v in form.multi_items() if isinstance(v, str) and k != "api_key"]
        )

    now = datetime.now(UTC)
    if token.last_used_at is None or token.last_used_at < now - timedelta(minutes=5):
        await tokens.update_last_used(token.id)
    sync = ReaderSync(session, token.user_id, getattr(request.app.state, "redis_pool", None))
    result: dict[str, Any] = {
        "api_version": 3,
        "auth": 1,
        "last_refreshed_on_time": int(now.timestamp()),
    }

    if "mark" in params:
        await mark(sync, params)
    if "unread_item_ids" in params or ("items" in params and "with_ids" not in params):
        await sync.refresh_smart(lambda: get_ranking_vector_client(request, session))

    if "feeds" in params or "groups" in params:
        folders = await sync.folders()
        feeds = await sync.feeds()
        if "groups" in params:
            result["groups"] = [{"id": SMART_ID, "title": SMART_TITLE}] + [
                {"id": folder.folder.reader_id, "title": folder.title} for folder in folders
            ]
        if "feeds" in params:
            result["feeds"] = [
                feed_response(SMART_ID, SMART_TITLE, str(request.url_for("fever")), "", 0)
            ] + [
                feed_response(
                    feed.reader_id,
                    sub.custom_title or feed.title or feed.url,
                    sanitize_url(feed.url) or "",
                    sanitize_url(feed.site_url) or "",
                    int(feed.last_fetched_at.timestamp()) if feed.last_fetched_at else 0,
                )
                for sub, feed in feeds
            ]
        result["feeds_groups"] = [{"group_id": SMART_ID, "feed_ids": str(SMART_ID)}]
        for folder in folders:
            folder_ids = sync.folder_stream(folder.folder, folders).folder_ids
            result["feeds_groups"].append(
                {
                    "group_id": folder.folder.reader_id,
                    "feed_ids": ",".join(
                        str(feed.reader_id) for sub, feed in feeds if sub.folder_id in folder_ids
                    ),
                }
            )

    for flag, stream in (
        ("unread_item_ids", ReaderStream(read=False)),
        ("saved_item_ids", ReaderStream(starred=True)),
    ):
        if flag in params:
            query = sync.query(stream)
            ids = await sync.item_ids(query.order_by(query.selected_columns["item_id"]))
            result[flag] = ",".join(map(str, ids))
    if "items" in params:
        query = sync.query()
        item_id = query.selected_columns["item_id"]
        result["total_items"] = await session.scalar(
            select(func.count()).select_from(query.with_only_columns(item_id).subquery())
        )
        if "since_id" in params:
            query = query.where(item_id > (positive_id(params["since_id"]) or 0))
        elif "max_id" in params:
            if maximum := positive_id(params["max_id"]):
                query = query.where(item_id < maximum)
        elif "with_ids" in params:
            query = query.where(item_id.in_(csv_ids(params["with_ids"])))
        else:
            stream = await fever_stream(sync, params.get("feed_id"), params.get("group_id"))
            if stream is not None:
                query = sync.query(stream)
                item_id = query.selected_columns["item_id"]
            elif "feed_id" in params or "group_id" in params:
                query = query.where(false())
        order = item_id.desc() if "max_id" in params and "since_id" not in params else item_id.asc()
        result["items"] = [
            {
                "id": item.id,
                "feed_id": item.feed_id,
                "title": item.entry.title,
                "author": item.entry.author or "",
                "html": item.html,
                "url": item.url,
                "is_saved": int(item.is_saved),
                "is_read": int(item.is_read),
                "created_on_time": int(item.published_at.timestamp()),
            }
            for item in await sync.items(query.order_by(order).limit(50))
        ]
    if "favicons" in params:
        result["favicons"] = []
    if "links" in params:
        result["links"] = []
    return result


def feed_response(
    feed_id: int, title: str, url: str, site_url: str, refreshed: int
) -> dict[str, int | str]:
    return {
        "id": feed_id,
        "favicon_id": 0,
        "title": title,
        "url": url,
        "site_url": site_url,
        "is_spark": 0,
        "last_updated_on_time": refreshed,
    }


def csv_ids(value: str) -> list[int]:
    return sorted({number for part in value.split(",") if (number := positive_id(part))})[:1000]


async def fever_stream(
    sync: ReaderSync, feed: str | None, group: str | None
) -> ReaderStream | None:
    if feed is not None:
        feed_id = positive_id(feed)
        return ReaderStream(feed_id=feed_id) if feed_id else None
    if group == "0":
        return ReaderStream()
    if group == str(SMART_ID):
        return ReaderStream(feed_id=SMART_ID)
    if group and (group_id := positive_id(group)):
        folders = await sync.folders()
        for folder in folders:
            if folder.folder.reader_id == group_id:
                return sync.folder_stream(folder.folder, folders)
    return None


async def mark(sync: ReaderSync, params: QueryParams) -> None:
    target, action, value = params["mark"], params.get("as"), params.get("id", "")
    if target == "item" and action in {"read", "unread", "saved", "unsaved"}:
        query = sync.query()
        query = query.where(query.selected_columns["item_id"].in_(csv_ids(value)))
        if action in {"read", "unread"}:
            await sync.set_state(query, read=action == "read")
        else:
            await sync.set_state(query, saved=action == "saved")
    elif target in {"feed", "group"} and action == "read":
        stream = await fever_stream(
            sync, value if target == "feed" else None, value if target == "group" else None
        )
        before = protocol_time(params.get("before", ""))
        if stream is None or (before is None and not (target == "group" and value == "0")):
            return
        query = sync.query(replace(stream, read=False))
        if before is not None:
            query = query.where(func.coalesce(Entry.published_at, Entry.created_at) <= before)
        await sync.set_state(query, read=True)
