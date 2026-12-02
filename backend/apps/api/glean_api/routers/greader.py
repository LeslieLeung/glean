"""Google Reader synchronization using the FreshRSS endpoint layout."""

import hashlib
import hmac
from dataclasses import replace
from datetime import UTC, datetime
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import PlainTextResponse
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import QueryParams

from glean_api.config import settings
from glean_api.dependencies import get_api_token_service, get_ranking_vector_client
from glean_api.reader_sync import (
    ITEM_PREFIX,
    SMART_FEED,
    SMART_ID,
    SMART_LABEL,
    SMART_TITLE,
    ItemQuery,
    ReaderItem,
    ReaderStream,
    ReaderSync,
    parse_item_id,
    positive_id,
    protocol_time,
)
from glean_core.services import APITokenService
from glean_core.services.api_token_service import reader_login_name
from glean_database.models import APIToken, APITokenScope, User
from glean_database.session import get_session
from glean_rss import sanitize_url

router = APIRouter()
api = APIRouter(prefix="/reader/api/0")
READING_LIST = "user/-/state/com.google/reading-list"
READ = "user/-/state/com.google/read"
UNREAD = "user/-/state/com.google/unread"
STARRED = "user/-/state/com.google/starred"
KEPT_UNREAD = "user/-/state/com.google/kept-unread"
NO_STORE = {"Cache-Control": "no-store"}


def auth_signature(token: APIToken) -> str:
    return hmac.new(
        settings.secret_key.encode(),
        f"greader:{token.id}:{token.token_hash}".encode(),
        hashlib.sha256,
    ).hexdigest()


@router.post("/accounts/ClientLogin", response_class=PlainTextResponse)
async def client_login(
    request: Request,
    session: Annotated[AsyncSession, Depends(get_session)],
    tokens: Annotated[APITokenService, Depends(get_api_token_service)],
) -> PlainTextResponse:
    async with request.form(max_files=0, max_fields=20) as form:
        username, password = form.get("Email"), form.get("Passwd")
        token = await tokens.verify_token(password) if isinstance(password, str) else None
    if token is not None and token.has_scope(APITokenScope.READER_SYNC):
        user = await session.get_one(User, token.user_id)
        if username == reader_login_name(user):
            credential = f"{token.id}/{auth_signature(token)}"
            await tokens.update_last_used(token.id)
            return PlainTextResponse(
                f"SID={credential}\nLSID=null\nAuth={credential}\n", headers=NO_STORE
            )
    return PlainTextResponse("Error=BadAuthentication\n", status_code=403, headers=NO_STORE)


async def authenticated_token(
    request: Request,
    response: Response,
    tokens: Annotated[APITokenService, Depends(get_api_token_service)],
) -> APIToken:
    response.headers.update(NO_STORE)
    scheme, _, rest = request.headers.get("Authorization", "").partition(" ")
    auth, equals, credential = rest.strip().partition("=")
    if scheme.lower() == "googlelogin" and equals and auth.lower() == "auth":
        token_id, _, signature = credential.partition("/")
        if len(token_id) == 36 and len(signature) == 64 and signature.isascii():
            try:
                UUID(token_id)
            except ValueError:
                pass
            else:
                token = await tokens.get_active_token(token_id)
                if token is not None and hmac.compare_digest(auth_signature(token), signature):
                    if not token.has_scope(APITokenScope.READER_SYNC):
                        raise HTTPException(
                            403,
                            "API token lacks required scope: reader:sync",
                            headers=NO_STORE,
                        )
                    return token
    raise HTTPException(401, "Bad authentication", headers=NO_STORE)


Token = Annotated[APIToken, Depends(authenticated_token)]


async def reader_sync(
    request: Request, token: Token, session: Annotated[AsyncSession, Depends(get_session)]
) -> ReaderSync:
    return ReaderSync(session, token.user_id, getattr(request.app.state, "redis_pool", None))


Sync = Annotated[ReaderSync, Depends(reader_sync)]


@api.get("/token", response_class=PlainTextResponse)
async def action_token(token: Token) -> str:
    return write_token(token)


def write_token(token: APIToken) -> str:
    return hashlib.sha256(f"write:{auth_signature(token)}".encode()).hexdigest()[:57]


async def parameters(request: Request) -> QueryParams:
    fields = list(request.query_params.multi_items())
    if request.method == "POST":
        async with request.form(max_files=0, max_fields=1000) as form:
            fields.extend((k, v) for k, v in form.multi_items() if isinstance(v, str))
    return QueryParams(fields)


async def write_parameters(request: Request, token: Token) -> QueryParams:
    params = await parameters(request)
    # Legacy clients may omit T or send x. Every mutation requires a GoogleLogin header.
    value = params.get("T", "")
    if value not in {"", "x"} and (
        not value.isascii() or not hmac.compare_digest(value, write_token(token))
    ):
        raise HTTPException(403, "Invalid action token")
    return params


Params = Annotated[QueryParams, Depends(parameters)]
WriteParams = Annotated[QueryParams, Depends(write_parameters)]


@api.get("/user-info")
async def user_info(sync: Sync) -> dict[str, Any]:
    user = await sync.session.get_one(User, sync.user_id)
    return {
        "userId": user.id,
        "userName": reader_login_name(user),
        "userEmail": user.email or "",
        "userProfileId": user.id,
        "userDisplayName": user.name or reader_login_name(user),
        "isBloggerUser": False,
    }


@api.get("/subscription/list")
async def subscriptions(request: Request, sync: Sync) -> dict[str, Any]:
    url = str(request.url_for("stream_contents", stream_id=SMART_FEED))
    folders = {row.folder.id: row for row in await sync.folders()}
    data: list[dict[str, Any]] = [
        {
            "id": SMART_FEED,
            "title": SMART_TITLE,
            "url": url,
            "htmlUrl": "",
            "iconUrl": "",
            "categories": [{"id": SMART_LABEL, "label": SMART_TITLE}],
        }
    ]
    for subscription, feed in await sync.feeds():
        folder = folders.get(subscription.folder_id or "")
        data.append(
            {
                "id": f"feed/{feed.reader_id}",
                "title": subscription.custom_title or feed.title or feed.url,
                "url": sanitize_url(feed.url) or "",
                "htmlUrl": sanitize_url(feed.site_url) or "",
                "iconUrl": sanitize_url(feed.icon_url) or "",
                "categories": [{"id": folder.stream, "label": folder.title}] if folder else [],
            }
        )
    return {"subscriptions": data}


@api.get("/tag/list")
async def tags(sync: Sync) -> dict[str, Any]:
    return {
        "tags": [
            {"id": STARRED},
            {"id": SMART_LABEL, "type": "folder"},
            *[{"id": folder.stream, "type": "folder"} for folder in await sync.folders()],
        ]
    }


@api.get("/unread-count")
async def unread_count(request: Request, sync: Sync) -> dict[str, Any]:
    await sync.refresh_smart(lambda: get_ranking_vector_client(request, sync.session))
    query = sync.query(ReaderStream(read=False))
    item_feed, arrived_at = query.selected_columns["feed_id"], query.selected_columns["arrived_at"]
    rows = await sync.session.execute(
        query.with_only_columns(item_feed, func.count(), func.max(arrived_at)).group_by(item_feed)
    )
    counts = {
        feed_id: (count, int(latest.timestamp() * 1_000_000)) for feed_id, count, latest in rows
    }
    feeds = await sync.feeds()
    folders = await sync.folders()
    streams = {
        READING_LIST: list(counts),
        SMART_LABEL: [SMART_ID],
        SMART_FEED: [SMART_ID],
        **{f"feed/{feed.reader_id}": [feed.reader_id] for _, feed in feeds},
    }
    for folder in folders:
        folder_ids = sync.folder_stream(folder.folder, folders).folder_ids
        streams[folder.stream] = [
            feed.reader_id for sub, feed in feeds if sub.folder_id in folder_ids
        ]
    return {
        "max": 1000,
        "unreadcounts": [
            {
                "id": stream,
                "count": sum(counts.get(feed_id, (0, 0))[0] for feed_id in ids),
                "newestItemTimestampUsec": str(
                    max((counts.get(feed_id, (0, 0))[1] for feed_id in ids), default=0)
                ),
            }
            for stream, ids in streams.items()
        ],
    }


def normalize_stream(selector: str) -> str:
    if selector in {"reading-list", "unread", "read", "starred", "kept-unread"}:
        return f"user/-/state/com.google/{selector}"
    return selector


def state_tag(value: str, user_id: str) -> str:
    return value.replace(f"user/{user_id}/state/", "user/-/state/", 1)


async def stream_query(
    request: Request, sync: ReaderSync, selector: str, params: QueryParams
) -> ItemQuery:
    stream = sync.greader_stream(normalize_stream(selector), await sync.folders())
    if (
        stream.feed_id in {None, SMART_ID}
        and not stream.folder_ids
        and stream.feed_url is None
        and stream.starred is not True
        and "c" not in params
    ):
        await sync.refresh_smart(lambda: get_ranking_vector_client(request, sync.session))
    query = sync.query(stream)
    arrived_at = query.selected_columns["arrived_at"]
    if oldest := protocol_time(params.get("ot", "")):
        query = query.where(arrived_at >= oldest)
    if newest := protocol_time(params.get("nt", "")):
        query = query.where(arrived_at <= newest)
    read, starred = query.selected_columns["is_read"], query.selected_columns["is_saved"]
    states = {READ: read, UNREAD: ~read, KEPT_UNREAD: ~read, STARRED: starred}
    for parameter, include in (("it", True), ("xt", False)):
        for tag in params.getlist(parameter):
            if (condition := states.get(state_tag(tag, sync.user_id))) is not None:
                query = query.where(condition if include else ~condition)
    return query


def page(
    query: ItemQuery, params: QueryParams, *, max_items: int, default_count: int
) -> tuple[ItemQuery, int]:
    count = min(positive_id(params.get("n", "")) or default_count, max_items)
    item_id = query.selected_columns["item_id"]
    ascending = params.get("r") == "o"
    if cursor := positive_id(params.get("c", "")):
        query = query.where(item_id > cursor if ascending else item_id < cursor)
    return query.order_by(item_id.asc() if ascending else item_id.desc()).limit(count + 1), count


@api.get("/stream/items/ids")
@api.post("/stream/items/ids", include_in_schema=False)
async def item_ids(request: Request, sync: Sync, params: Params) -> dict[str, Any]:
    query = await stream_query(request, sync, params.get("s", READING_LIST), params)
    query, count = page(query, params, max_items=10_000, default_count=1000)
    ids = await sync.item_ids(query)
    data: dict[str, Any] = {"itemRefs": [{"id": str(item_id)} for item_id in ids[:count]]}
    if len(ids) > count:
        data["continuation"] = str(ids[count - 1])
    return data


def item_response(item: ReaderItem, folder: str | None) -> dict[str, Any]:
    smart = item.feed_id == SMART_ID
    categories = [READING_LIST]
    if smart:
        categories.append(SMART_LABEL)
    elif folder:
        categories.append(folder)
    if item.is_read:
        categories.append(READ)
    if item.is_saved:
        categories.append(STARRED)
    alternate = [{"href": item.url, "type": "text/html"}] if item.url else []
    return {
        "id": f"{ITEM_PREFIX}{item.id:016x}",
        "crawlTimeMsec": str(int(item.arrived_at.timestamp() * 1000)),
        "timestampUsec": str(int(item.arrived_at.timestamp() * 1_000_000)),
        "published": int(item.published_at.timestamp()),
        "updated": int(item.published_at.timestamp()),
        "title": item.entry.title,
        "author": item.entry.author or "",
        "canonical": alternate,
        "alternate": alternate,
        "categories": categories,
        "summary": {"content": item.html},
        "origin": {
            "streamId": f"feed/{item.feed_id}",
            "title": SMART_TITLE if smart else item.title,
            "htmlUrl": sanitize_url(item.feed.site_url) or "",
        },
    }


async def contents(sync: ReaderSync, query: ItemQuery, stream: str, limit: int) -> dict[str, Any]:
    items = await sync.items(query)
    folders = {row.folder.id: row.stream for row in await sync.folders()}
    feed_labels = {
        feed.reader_id: folders.get(sub.folder_id or "") for sub, feed in await sync.feeds()
    }
    data: dict[str, Any] = {
        "id": stream,
        "updated": int(datetime.now(UTC).timestamp()),
        "items": [item_response(item, feed_labels.get(item.feed_id)) for item in items[:limit]],
    }
    if len(items) > limit:
        data["continuation"] = str(items[limit - 1].id)
    return data


@api.get("/stream/contents/{stream_id:path}")
async def stream_contents(
    request: Request, sync: Sync, params: Params, stream_id: str
) -> dict[str, Any]:
    stream_id = normalize_stream(stream_id)
    query = await stream_query(request, sync, stream_id, params)
    query, count = page(query, params, max_items=1000, default_count=20)
    return await contents(sync, query, stream_id, count)


def selected_items(sync: ReaderSync, params: QueryParams) -> ItemQuery:
    ids = {item_id for value in params.getlist("i")[:1000] if (item_id := parse_item_id(value))}
    query = sync.query()
    return query.where(query.selected_columns["item_id"].in_(ids))


@api.get("/stream/items/contents")
@api.post("/stream/items/contents", include_in_schema=False)
async def items_by_id(sync: Sync, params: Params) -> dict[str, Any]:
    query = selected_items(sync, params)
    item_id = query.selected_columns["item_id"]
    order = item_id.asc() if params.get("r") == "o" else item_id.desc()
    return await contents(sync, query.order_by(order), READING_LIST, 1000)


@api.post("/edit-tag", response_class=PlainTextResponse)
async def edit_tag(sync: Sync, params: WriteParams) -> str:
    added = {state_tag(tag, sync.user_id) for tag in params.getlist("a")}
    removed = {state_tag(tag, sync.user_id) for tag in params.getlist("r")}
    read = None
    if READ in added or KEPT_UNREAD in removed:
        read = True
    elif READ in removed or KEPT_UNREAD in added:
        read = False
    saved = True if STARRED in added else False if STARRED in removed else None
    await sync.set_state(selected_items(sync, params), read=read, saved=saved)
    return "OK"


@api.post("/mark-all-as-read", response_class=PlainTextResponse)
async def mark_all_read(sync: Sync, params: WriteParams) -> str:
    selector = normalize_stream(params.get("s", READING_LIST))
    stream = sync.greader_stream(selector, await sync.folders())
    query = sync.query(replace(stream, read=False))
    if "ts" in params:
        timestamp = params["ts"]
        before = protocol_time(timestamp, microseconds=len(timestamp) >= 16)
        if before is None:
            raise HTTPException(400, "Invalid timestamp")
        query = query.where(query.selected_columns["arrived_at"] <= before)
    await sync.set_state(query, read=True)
    return "OK"


router.include_router(api)
