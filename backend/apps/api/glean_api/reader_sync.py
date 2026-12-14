"""Shared reader protocol queries and mutations."""

from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import cast as type_cast

from arq.connections import ArqRedis
from fastapi import HTTPException
from sqlalchemy import BigInteger, String, and_, cast, func, literal, null, or_, select, union_all
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import ColumnElement, Select

from glean_core.published_at import effective_published_at
from glean_core.schemas.bookmark import BookmarkCreate
from glean_core.services import BookmarkService, EntryService
from glean_core.services.article_content import article_content_for
from glean_core.services.entry_dedup import (
    linkless_entry_id,
    lock_user_entry_state,
    url_user_entry_id,
)
from glean_core.services.entry_ranker import EmbeddingReader
from glean_database.models import (
    Bookmark,
    Entry,
    Feed,
    Folder,
    ReaderRecommendation,
    ReaderSmartScan,
    Subscription,
    UserEntry,
)
from glean_rss import sanitize_html, sanitize_url

SMART_ID = 1
SMART_TITLE = "Smart"
SMART_FEED = "feed/1"
SMART_LABEL = "user/-/label/Smart"
ITEM_PREFIX = "tag:google.com,2005:reader/item/"
MAX_ITEM_ID = 2**63 - 1
SMART_MIN_SCORE = 70
SMART_LOOKBACK = timedelta(days=7)
SMART_CANDIDATE_LIMIT = 200

ItemQuery = Select[tuple[int, int, datetime, Entry, Feed, str, bool, bool]]


def positive_id(value: str) -> int | None:
    if len(value) <= 19 and value.isascii() and value.isdecimal():
        number = int(value)
        if 0 < number <= MAX_ITEM_ID:
            return number
    return None


def parse_item_id(value: str) -> int | None:
    if value.startswith(ITEM_PREFIX):
        value = value[len(ITEM_PREFIX) :]
    elif len(value) != 16 or not (value.startswith("0") or any(c in "abcdefABCDEF" for c in value)):
        return positive_id(value)
    if len(value) == 16 and all(c in "0123456789abcdefABCDEF" for c in value):
        number = int(value, 16)
        if 0 < number <= MAX_ITEM_ID:
            return number
    return None


def protocol_time(value: str, *, microseconds: bool = False) -> datetime | None:
    if value == "0":
        return datetime.fromtimestamp(0, UTC)
    number = positive_id(value)
    if number is None:
        return None
    try:
        return datetime.fromtimestamp(number / 1_000_000 if microseconds else number, UTC)
    except (ValueError, OverflowError, OSError):
        return None


@dataclass(frozen=True)
class ReaderFolder:
    folder: Folder
    title: str

    @property
    def stream(self) -> str:
        return f"user/-/label/{self.title}"


@dataclass(frozen=True)
class ReaderItem:
    id: int
    feed_id: int
    arrived_at: datetime
    entry: Entry
    feed: Feed
    title: str
    is_read: bool
    is_saved: bool
    content: str | None

    @property
    def published_at(self) -> datetime:
        return effective_published_at(self.entry.published_at, self.entry.created_at)

    @property
    def url(self) -> str:
        return sanitize_url(self.entry.url) or ""

    @property
    def html(self) -> str:
        return sanitize_html(self.content or self.entry.summary) or ""


@dataclass(frozen=True)
class ReaderStream:
    feed_id: int | None = None
    feed_url: str | None = None
    folder_ids: tuple[str, ...] = ()
    read: bool | None = None
    starred: bool | None = None


class ReaderSync:
    def __init__(self, session: AsyncSession, user_id: str, redis: ArqRedis | None):
        self.session = session
        self.user_id = user_id
        self.redis = redis

    async def feeds(self) -> list[tuple[Subscription, Feed]]:
        result = await self.session.execute(
            select(Subscription, Feed)
            .join(Feed, Feed.id == Subscription.feed_id)
            .where(Subscription.user_id == self.user_id)
            .order_by(Feed.reader_id)
        )
        return [(sub, feed) for sub, feed in result]

    async def folders(self) -> list[ReaderFolder]:
        folders = (
            await self.session.scalars(
                select(Folder)
                .where(Folder.user_id == self.user_id, Folder.type == "feed")
                .order_by(Folder.position, Folder.reader_id)
            )
        ).all()
        by_id = {folder.id: folder for folder in folders}
        paths: list[str] = []
        for folder in folders:
            parts = [folder.name]
            parent_id = folder.parent_id
            while parent_id in by_id:
                parent = by_id[parent_id]
                parts.append(parent.name)
                parent_id = parent.parent_id
            paths.append(" / ".join(reversed(parts)))

        counts = Counter(paths)
        used = {SMART_TITLE}
        output: list[ReaderFolder] = []
        for folder, title in zip(folders, paths, strict=True):
            if counts[title] > 1 or title in used:
                title = f"{title} ({folder.reader_id})"
                while title in used or title in counts:
                    title += " "
            used.add(title)
            output.append(ReaderFolder(folder, title))
        return output

    @staticmethod
    def folder_stream(folder: Folder, folders: list[ReaderFolder]) -> ReaderStream:
        ids = [folder.id]
        for parent_id in ids:
            ids.extend(row.folder.id for row in folders if row.folder.parent_id == parent_id)
        return ReaderStream(folder_ids=tuple(ids))

    async def refresh_smart(
        self, get_embeddings: Callable[[], Awaitable[EmbeddingReader | None]]
    ) -> None:
        """Publish newly qualifying recommendations with their own incremental IDs."""
        await self.session.execute(
            insert(ReaderSmartScan)
            .values(user_id=self.user_id)
            .on_conflict_do_nothing(index_elements=[ReaderSmartScan.user_id])
        )
        scan = await self.session.get_one(ReaderSmartScan, self.user_id, with_for_update=True)
        candidates = (
            select(Entry.id, Entry.reader_id)
            .join(Subscription, Subscription.feed_id == Entry.feed_id)
            .outerjoin(UserEntry, self._state_join)
            .outerjoin(
                ReaderRecommendation,
                (ReaderRecommendation.entry_id == Entry.id)
                & (ReaderRecommendation.user_id == self.user_id),
            )
            .where(
                Subscription.user_id == self.user_id,
                UserEntry.is_read.is_not(True),
                ReaderRecommendation.entry_id.is_(None),
                Entry.created_at >= datetime.now(UTC) - SMART_LOOKBACK,
            )
            .order_by(Entry.reader_id.desc())
            .limit(SMART_CANDIDATE_LIMIT)
        )
        if scan.before_id is not None:
            candidates = candidates.where(Entry.reader_id < scan.before_id)
        rows = (await self.session.execute(candidates)).all()
        # Advance even if nothing qualifies. Restart after a full pass so preference
        # changes can promote earlier candidates and new items enter the next pass.
        scan.before_id = rows[-1][1] if len(rows) == SMART_CANDIDATE_LIMIT else None
        scores = []
        if rows:
            scores = await EntryService(self.session).score_reader_entries(
                self.user_id, [entry_id for entry_id, _ in rows], get_embeddings
            )
        recommended = [
            {"user_id": self.user_id, "entry_id": item.id}
            for item in sorted(scores, key=lambda item: item.score)
            if item.score >= SMART_MIN_SCORE
        ]
        if recommended:
            await self.session.execute(
                insert(ReaderRecommendation)
                .values(recommended)
                .on_conflict_do_nothing(
                    index_elements=[ReaderRecommendation.user_id, ReaderRecommendation.entry_id]
                )
            )
        await self.session.commit()

    @property
    def _state_join(self) -> ColumnElement[bool]:
        return (UserEntry.user_id == self.user_id) & (
            UserEntry.id == url_user_entry_id(self.user_id)
        )

    @property
    def _bookmarks(self) -> Select[tuple[str]]:
        return (
            select(Bookmark.id)
            .where(
                Bookmark.user_id == self.user_id,
                or_(
                    Bookmark.entry_id == Entry.id, and_(Entry.url != "", Bookmark.url == Entry.url)
                ),
            )
            .correlate(Entry)
        )

    def query(self, stream: ReaderStream = ReaderStream()) -> ItemQuery:
        """Build a user-scoped stream whose original and Smart IDs share article state."""
        source = (
            select(
                Entry.reader_id.label("item_id"),
                Entry.id.label("entry_id"),
                Feed.reader_id.label("feed_id"),
                Entry.created_at.label("arrived_at"),
            )
            .join(Subscription, Subscription.feed_id == Entry.feed_id)
            .join(Feed, Feed.id == Entry.feed_id)
            .where(Subscription.user_id == self.user_id)
        )
        smart = (
            select(
                ReaderRecommendation.reader_id.label("item_id"),
                ReaderRecommendation.entry_id.label("entry_id"),
                literal(SMART_ID, BigInteger).label("feed_id"),
                ReaderRecommendation.created_at.label("arrived_at"),
            )
            .join(Entry, Entry.id == ReaderRecommendation.entry_id)
            .join(Subscription, Subscription.feed_id == Entry.feed_id)
            .where(
                ReaderRecommendation.user_id == self.user_id,
                Subscription.user_id == self.user_id,
            )
        )
        if stream.feed_id == SMART_ID:
            items = smart.subquery()
        elif stream.feed_id or stream.folder_ids or stream.feed_url:
            if stream.feed_id:
                source = source.where(Feed.reader_id == stream.feed_id)
            if stream.folder_ids:
                source = source.where(Subscription.folder_id.in_(stream.folder_ids))
            if stream.feed_url:
                source = source.where(Feed.url == stream.feed_url)
            items = source.subquery()
        else:
            items = union_all(source, smart).subquery()

        query = (
            select(
                items.c.item_id,
                items.c.feed_id,
                items.c.arrived_at,
                Entry,
                Feed,
                func.coalesce(Subscription.custom_title, Feed.title, Feed.url),
                UserEntry.is_read.is_(True).label("is_read"),
                self._bookmarks.exists().label("is_saved"),
                article_content_for(self.user_id),
            )
            .select_from(items)
            .join(Entry, Entry.id == items.c.entry_id)
            .join(Feed, Feed.id == Entry.feed_id)
            .join(
                Subscription,
                (Subscription.feed_id == Feed.id) & (Subscription.user_id == self.user_id),
            )
            .outerjoin(UserEntry, self._state_join)
        )
        if stream.read is not None:
            query = query.where(
                UserEntry.is_read.is_(stream.read)
                if stream.read
                else UserEntry.is_read.is_not(True)
            )
        if stream.starred is not None:
            query = query.where(
                self._bookmarks.exists() if stream.starred else ~self._bookmarks.exists()
            )
        return type_cast(ItemQuery, query)

    async def items(self, query: ItemQuery) -> list[ReaderItem]:
        return [ReaderItem(*row) for row in await self.session.execute(query)]

    async def item_ids(self, query: ItemQuery) -> list[int]:
        column = query.selected_columns["item_id"]
        return list(await self.session.scalars(query.with_only_columns(column)))

    async def set_state(
        self, query: ItemQuery, *, read: bool | None = None, saved: bool | None = None
    ) -> None:
        identity = (Entry.url, linkless_entry_id())
        if read is not None:
            await lock_user_entry_state(self.session, self.user_id)
            entries = (
                query.with_only_columns(
                    func.coalesce(UserEntry.entry_id, Entry.id).label("entry_id")
                )
                .order_by(*identity, Entry.id)
                .distinct(*identity)
                .subquery()
            )
            changes = insert(UserEntry).from_select(
                ["id", "user_id", "entry_id", "is_read", "read_at", "read_later", "manual_unread"],
                select(
                    cast(func.gen_random_uuid(), String),
                    literal(self.user_id),
                    entries.c.entry_id,
                    literal(read),
                    func.now() if read else null(),
                    literal(False),
                    literal(not read),
                ).order_by(entries.c.entry_id),
                include_defaults=False,
            )
            await self.session.execute(
                changes.on_conflict_do_update(
                    index_elements=[UserEntry.user_id, UserEntry.entry_id],
                    set_={
                        "is_read": read,
                        "read_at": changes.excluded.read_at,
                        "manual_unread": changes.excluded.manual_unread,
                        "updated_at": func.now(),
                    },
                    where=or_(
                        UserEntry.is_read.is_distinct_from(read),
                        UserEntry.manual_unread.is_distinct_from(not read),
                    ),
                )
            )
            await self.session.commit()
        if saved is True:
            entries = await self.session.scalars(
                query.with_only_columns(Entry.id).order_by(*identity, Entry.id).distinct(*identity)
            )
            bookmarks = BookmarkService(self.session, self.redis)
            for entry_id in entries:
                bookmark, needs_content = await bookmarks.create_bookmark(
                    self.user_id, BookmarkCreate(entry_id=entry_id, url=None, title=None)
                )
                if needs_content:
                    await bookmarks.queue_content(bookmark.id)
        elif saved is False:
            entry_ids = query.with_only_columns(Entry.id).order_by(None)
            urls = query.with_only_columns(Entry.url).where(Entry.url != "").order_by(None)
            ids = list(
                await self.session.scalars(
                    select(Bookmark.id).where(
                        Bookmark.user_id == self.user_id,
                        or_(Bookmark.entry_id.in_(entry_ids), Bookmark.url.in_(urls)),
                    )
                )
            )
            bookmarks = BookmarkService(self.session, self.redis)
            for bookmark_id in ids:
                try:
                    await bookmarks.delete_bookmark(bookmark_id, self.user_id)
                except ValueError:
                    # A concurrent request may have already removed this bookmark.
                    continue

    def greader_stream(self, selector: str, folders: list[ReaderFolder]) -> ReaderStream:
        if selector.startswith("feed/"):
            feed = selector.removeprefix("feed/")
            if feed_id := positive_id(feed):
                return ReaderStream(feed_id=feed_id)
            if sanitize_url(feed) == feed:
                return ReaderStream(feed_url=feed)
        if selector.startswith("user/"):
            parts = selector.split("/", 2)
            if len(parts) == 3 and parts[1] in {"-", self.user_id}:
                label = f"user/-/{parts[2]}"
                if label == SMART_LABEL:
                    return ReaderStream(feed_id=SMART_ID)
                for folder in folders:
                    if label == folder.stream:
                        return self.folder_stream(folder.folder, folders)
                match parts[2]:
                    case "state/com.google/reading-list":
                        return ReaderStream()
                    case "state/com.google/read":
                        return ReaderStream(read=True)
                    case "state/com.google/unread" | "state/com.google/kept-unread":
                        return ReaderStream(read=False)
                    case "state/com.google/starred":
                        return ReaderStream(starred=True)
                    case _:
                        pass
        raise HTTPException(404, "Stream not found")
