"""
Feed and subscription service.

Handles feed discovery, subscription management, and OPML import/export.
"""

import hashlib
import json
import math
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from glean_core.schemas import (
    CreateVirtualFeedRequest,
    SubscriptionListResponse,
    SubscriptionResponse,
    SubscriptionSyncResponse,
    UpdateVirtualFeedRequest,
)
from glean_core.schemas.article_fetch import ArticleFetchRuleResponse, ArticleFetchRuleUpdate
from glean_database.models import (
    Entry,
    Feed,
    FeedSourceType,
    FeedStatus,
    Folder,
    Subscription,
    UserEntry,
    VectorCleanupPending,
    virtual_feed_url,
)
from glean_database.models.base import generate_uuid

from .api_token_service import APITokenService
from .entry_dedup import count_distinct_articles, lock_user_entry_state, url_user_entry_id

# Sentinel for unset values
UNSET: object = object()


class FeedService:
    """Feed and subscription management service."""

    def __init__(self, session: AsyncSession):
        """
        Initialize feed service.

        Args:
            session: Database session.
        """
        self.session = session

    async def get_user_subscriptions(
        self, user_id: str, folder_id: str | None = None
    ) -> list[SubscriptionResponse]:
        """
        Get all subscriptions for a user (unpaginated, for internal use).

        Args:
            user_id: User identifier.
            folder_id: Optional folder filter. If provided, returns only subscriptions in that folder.
                       Use empty string "" to get ungrouped subscriptions (folder_id is None).

        Returns:
            List of subscription responses.
        """
        stmt = (
            select(Subscription)
            .where(Subscription.user_id == user_id)
            .options(selectinload(Subscription.feed))
            .order_by(Subscription.created_at.desc())
        )

        # Apply folder filter if provided
        if folder_id == "":
            # Empty string means get ungrouped subscriptions
            stmt = stmt.where(Subscription.folder_id.is_(None))
        elif folder_id is not None:
            stmt = stmt.where(Subscription.folder_id == folder_id)

        result = await self.session.execute(stmt)
        subscriptions = result.scalars().all()

        # Calculate unread counts for each subscription
        responses: list[SubscriptionResponse] = []
        for sub in subscriptions:
            # Count entries in this feed that are either:
            # 1. Not in user_entries (never seen)
            # 2. In user_entries but is_read = False
            unread_stmt = (
                select(count_distinct_articles())
                .where(Entry.feed_id == sub.feed_id)
                .outerjoin(
                    UserEntry,
                    UserEntry.id == url_user_entry_id(user_id),
                )
                .where((UserEntry.id.is_(None)) | (UserEntry.is_read.is_(False)))
            )
            unread_result = await self.session.execute(unread_stmt)
            unread_count = unread_result.scalar() or 0

            # Create response with unread count
            response_dict = {
                "id": sub.id,
                "user_id": sub.user_id,
                "feed_id": sub.feed_id,
                "custom_title": sub.custom_title,
                "folder_id": sub.folder_id,
                "created_at": sub.created_at,
                "feed": sub.feed,
                "unread_count": unread_count,
                "auto_read_ads": sub.auto_read_ads,
            }
            responses.append(SubscriptionResponse.model_validate(response_dict))

        return responses

    async def get_user_subscriptions_sync(self, user_id: str) -> SubscriptionSyncResponse:
        """
        Get all subscriptions for a user with ETag for sync.

        This method returns all subscriptions along with an ETag that can be used
        for caching. The ETag is based on subscription IDs, updated_at timestamps,
        and unread counts.

        Args:
            user_id: User identifier.

        Returns:
            Sync response with subscriptions and ETag.
        """
        # Get all subscriptions
        subscriptions = await self.get_user_subscriptions(user_id)

        # Compute ETag based on subscription data
        etag = self._compute_subscriptions_etag(subscriptions)

        return SubscriptionSyncResponse(items=subscriptions, etag=etag)

    def _compute_subscriptions_etag(self, subscriptions: list[SubscriptionResponse]) -> str:
        """
        Compute an ETag for subscription list.

        The ETag is based on:
        - Subscription IDs (for add/remove detection)
        - Feed updated_at timestamps (for feed data changes)
        - Unread counts (for state changes)
        - Custom titles and folder assignments

        Args:
            subscriptions: List of subscriptions.

        Returns:
            ETag string (MD5 hash).
        """
        # Build a string that uniquely identifies the current state
        parts: list[str] = []
        for sub in sorted(subscriptions, key=lambda s: s.id):
            ingest_config_json = (
                json.dumps(sub.feed.ingest_config, sort_keys=True, separators=(",", ":"))
                if sub.feed.ingest_config is not None
                else ""
            )
            parts.append(
                f"{sub.id}:{sub.feed.source_type}:{sub.feed.title or ''}:"
                f"{sub.feed.description or ''}:{sub.feed.icon_url or ''}:"
                f"{sub.feed.site_url or ''}:{sub.feed.language or ''}:"
                f"{ingest_config_json}:"
                f"{sub.feed.last_fetched_at or ''}:{sub.unread_count}:"
                f"{sub.custom_title or ''}:{sub.folder_id or ''}:{sub.auto_read_ads}:"
                f"{sub.feed.status}:{sub.feed.error_count}:{sub.feed.last_success_at or ''}:"
                f"{sub.feed.fetch_error_message or ''}"
            )
        content = "|".join(parts)
        return hashlib.md5(content.encode()).hexdigest()

    async def get_user_subscriptions_paginated(
        self,
        user_id: str,
        page: int = 1,
        per_page: int = 20,
        folder_id: str | None = None,
        search: str | None = None,
        include_descendants: bool = False,
        failed_only: bool = False,
    ) -> SubscriptionListResponse:
        """
        Get paginated subscriptions for a user.

        Args:
            user_id: User identifier.
            page: Page number (1-indexed).
            per_page: Items per page.
            folder_id: Optional folder filter. If provided, returns only subscriptions in that folder.
                       Use empty string "" to get ungrouped subscriptions (folder_id is None).
            search: Optional search query to filter by title or URL.
            failed_only: Only include feeds with unresolved fetch failures.

        Returns:
            Paginated subscription list response.
        """
        # Build base query
        base_stmt = select(Subscription).where(Subscription.user_id == user_id)

        # Apply folder filter if provided
        if folder_id == "":
            # Empty string means get ungrouped subscriptions
            base_stmt = base_stmt.where(Subscription.folder_id.is_(None))
        elif folder_id is not None:
            folder_ids = [folder_id]
            if include_descendants:
                folders = (
                    await self.session.execute(
                        select(Folder.id, Folder.parent_id).where(
                            Folder.user_id == user_id, Folder.type == "feed"
                        )
                    )
                ).all()
                for current in folder_ids:
                    folder_ids.extend(
                        row.id
                        for row in folders
                        if row.parent_id == current and row.id not in folder_ids
                    )
            base_stmt = base_stmt.where(Subscription.folder_id.in_(folder_ids))

        # Join once so failure filtering and search can be combined before pagination.
        if search or failed_only:
            base_stmt = base_stmt.join(Subscription.feed)
        if failed_only:
            base_stmt = base_stmt.where(
                (Feed.error_count > 0)
                | (Feed.status.in_(["error", "disabled"]))
                | (Feed.fetch_error_message.is_not(None) & (Feed.fetch_error_message != ""))
            )

        # Apply search filter if provided
        if search:
            from glean_core import escape_like_pattern

            search_term = f"%{escape_like_pattern(search.lower())}%"
            base_stmt = base_stmt.where(
                (func.lower(Subscription.custom_title).like(search_term, escape="\\"))
                | (func.lower(Feed.title).like(search_term, escape="\\"))
                | (func.lower(Feed.url).like(search_term, escape="\\"))
            )

        # Get total count
        count_stmt = select(func.count()).select_from(base_stmt.subquery())
        total_result = await self.session.execute(count_stmt)
        total = total_result.scalar() or 0

        # Calculate pagination
        total_pages = math.ceil(total / per_page) if total > 0 else 1
        offset = (page - 1) * per_page

        # Get paginated items
        stmt = (
            base_stmt.options(selectinload(Subscription.feed))
            .order_by(Subscription.created_at.desc())
            .offset(offset)
            .limit(per_page)
        )
        result = await self.session.execute(stmt)
        subscriptions = result.scalars().all()

        # Calculate unread counts for each subscription
        responses: list[SubscriptionResponse] = []
        for sub in subscriptions:
            # Count entries in this feed that are either:
            # 1. Not in user_entries (never seen)
            # 2. In user_entries but is_read = False
            unread_stmt = (
                select(count_distinct_articles())
                .where(Entry.feed_id == sub.feed_id)
                .outerjoin(
                    UserEntry,
                    UserEntry.id == url_user_entry_id(user_id),
                )
                .where((UserEntry.id.is_(None)) | (UserEntry.is_read.is_(False)))
            )
            unread_result = await self.session.execute(unread_stmt)
            unread_count = unread_result.scalar() or 0

            # Create response with unread count
            response_dict = {
                "id": sub.id,
                "user_id": sub.user_id,
                "feed_id": sub.feed_id,
                "custom_title": sub.custom_title,
                "folder_id": sub.folder_id,
                "created_at": sub.created_at,
                "feed": sub.feed,
                "unread_count": unread_count,
                "auto_read_ads": sub.auto_read_ads,
            }
            responses.append(SubscriptionResponse.model_validate(response_dict))

        return SubscriptionListResponse(
            items=responses,
            total=total,
            page=page,
            per_page=per_page,
            total_pages=total_pages,
        )

    async def get_subscription(self, subscription_id: str, user_id: str) -> SubscriptionResponse:
        """
        Get a specific subscription.

        Args:
            subscription_id: Subscription identifier.
            user_id: User identifier for authorization.

        Returns:
            Subscription response.

        Raises:
            ValueError: If subscription not found or unauthorized.
        """
        stmt = (
            select(Subscription)
            .where(Subscription.id == subscription_id, Subscription.user_id == user_id)
            .options(selectinload(Subscription.feed))
        )
        result = await self.session.execute(stmt)
        subscription = result.scalar_one_or_none()

        if not subscription:
            raise ValueError("Subscription not found")

        return SubscriptionResponse.model_validate(subscription)

    async def _validate_folder(self, user_id: str, folder_id: str | None) -> None:
        if folder_id is None:
            return
        folder = await self.session.scalar(
            select(Folder).where(
                Folder.id == folder_id, Folder.user_id == user_id, Folder.type == "feed"
            )
        )
        if folder is None:
            raise ValueError("Feed folder not found")

    async def find_subscription_by_url(self, user_id: str, url: str) -> SubscriptionResponse | None:
        subscription = await self.session.scalar(
            select(Subscription)
            .join(Subscription.feed)
            .where(Subscription.user_id == user_id, Feed.url == url)
            .options(selectinload(Subscription.feed))
        )
        return SubscriptionResponse.model_validate(subscription) if subscription else None

    async def create_subscription(
        self,
        user_id: str,
        feed_url: str,
        feed_title: str | None = None,
        folder_id: str | None = None,
        custom_title: str | None = None,
    ) -> SubscriptionResponse:
        """
        Create a new subscription.

        Args:
            user_id: User identifier.
            feed_url: Feed URL.
            feed_title: Optional feed title (if None, uses URL as title).
            folder_id: Optional folder to place the subscription in.

        Returns:
            Subscription response.

        Raises:
            ValueError: If subscription already exists.
        """
        await self._validate_folder(user_id, folder_id)
        # Check if feed exists
        stmt = select(Feed).where(Feed.url == feed_url)
        result = await self.session.execute(stmt)
        feed = result.scalar_one_or_none()

        if not feed:
            # Create new feed
            title = feed_title if feed_title else feed_url
            feed = Feed(url=feed_url, title=title, status="active")
            self.session.add(feed)
            await self.session.flush()
        elif feed.source_type == FeedSourceType.VIRTUAL.value:
            raise ValueError("Cannot subscribe to a private virtual feed")

        # Check if subscription already exists
        stmt = select(Subscription).where(
            Subscription.user_id == user_id, Subscription.feed_id == feed.id
        )
        result = await self.session.execute(stmt)
        existing = result.scalar_one_or_none()

        if existing:
            raise ValueError("Already subscribed to this feed")

        # Create subscription
        subscription = Subscription(
            user_id=user_id, feed_id=feed.id, folder_id=folder_id, custom_title=custom_title
        )
        self.session.add(subscription)
        await self.session.flush()

        # Load feed relationship before commit
        stmt = (
            select(Subscription)
            .where(Subscription.id == subscription.id)
            .options(selectinload(Subscription.feed))
        )
        result = await self.session.execute(stmt)
        subscription = result.scalar_one()

        # Validate to Pydantic model while session is still open
        response = SubscriptionResponse.model_validate(subscription)

        await self.session.commit()

        return response

    async def create_virtual_feed(
        self,
        user_id: str,
        data: CreateVirtualFeedRequest,
    ) -> SubscriptionResponse:
        """Create a creator-private virtual feed and subscribe its owner."""
        await self._validate_folder(user_id, data.folder_id)

        feed_id = generate_uuid()
        feed = Feed(
            id=feed_id,
            url=virtual_feed_url(feed_id),
            source_type=FeedSourceType.VIRTUAL.value,
            owner_user_id=user_id,
            title=data.title,
            description=data.description,
            icon_url=data.icon_url,
            site_url=data.site_url,
            language=data.language,
            ingest_config=data.ingest_config.model_dump() if data.ingest_config else None,
            status=FeedStatus.ACTIVE,
        )
        self.session.add(feed)
        await self.session.flush()

        subscription = Subscription(
            user_id=user_id,
            feed_id=feed.id,
            folder_id=data.folder_id,
        )
        self.session.add(subscription)
        await self.session.flush()

        stmt = (
            select(Subscription)
            .where(Subscription.id == subscription.id)
            .options(selectinload(Subscription.feed))
        )
        subscription = (await self.session.execute(stmt)).scalar_one()
        response = SubscriptionResponse.model_validate(subscription)
        await self.session.commit()
        return response

    async def update_virtual_feed(
        self,
        feed_id: str,
        user_id: str,
        data: UpdateVirtualFeedRequest,
    ) -> SubscriptionResponse:
        """Update metadata or ingest configuration of an owned virtual feed."""
        stmt = (
            select(Subscription)
            .join(Subscription.feed)
            .where(
                Subscription.user_id == user_id,
                Feed.id == feed_id,
                Feed.source_type == FeedSourceType.VIRTUAL.value,
                Feed.owner_user_id == user_id,
            )
            .options(selectinload(Subscription.feed))
        )
        if data.auto_read_ads is not None:
            stmt = stmt.with_for_update(of=Subscription)
        subscription = (await self.session.execute(stmt)).scalar_one_or_none()
        if subscription is None:
            raise ValueError("Virtual feed not found")

        if data.auto_read_ads is not None:
            self._set_auto_read_ads([subscription], data.auto_read_ads)

        feed = subscription.feed
        fields = data.model_fields_set
        if "title" in fields and data.title is not None:
            feed.title = data.title
        if "description" in fields:
            feed.description = data.description
        if "icon_url" in fields:
            feed.icon_url = data.icon_url
        if "site_url" in fields:
            feed.site_url = data.site_url
        if "language" in fields:
            feed.language = data.language
        if "ingest_config" in fields:
            feed.ingest_config = data.ingest_config.model_dump() if data.ingest_config else None

        await self.session.commit()
        await self.session.refresh(feed)
        return SubscriptionResponse.model_validate(subscription)

    async def delete_virtual_feed(self, feed_id: str, user_id: str) -> tuple[str | None, list[str]]:
        """Delete an owned virtual feed via its owner's subscription."""
        subscription_id = await self.session.scalar(
            select(Subscription.id)
            .join(Subscription.feed)
            .where(
                Subscription.user_id == user_id,
                Feed.id == feed_id,
                Feed.source_type == FeedSourceType.VIRTUAL.value,
                Feed.owner_user_id == user_id,
            )
        )
        if subscription_id is None:
            raise ValueError("Virtual feed not found")
        return await self.delete_subscription(subscription_id, user_id)

    async def delete_subscription(
        self, subscription_id: str, user_id: str
    ) -> tuple[str | None, list[str]]:
        """
        Delete a subscription and clean up related data.

        This method:
        1. Deletes the user's UserEntry records for entries in this feed
        2. Deletes the subscription
        3. If no other users subscribe to the feed, deletes the feed and its entries

        Args:
            subscription_id: Subscription identifier.
            user_id: User identifier for authorization.

        Returns:
            Tuple of (orphaned_feed_id, entry_ids).
            - orphaned_feed_id: feed_id if deleted, None if still has subscribers.
            - entry_ids: List of entry IDs that were deleted (for Milvus cleanup).

        Raises:
            ValueError: If subscription not found or unauthorized.
        """
        await lock_user_entry_state(self.session, user_id)
        stmt = select(Subscription).where(
            Subscription.id == subscription_id, Subscription.user_id == user_id
        )
        result = await self.session.execute(stmt)
        subscription = result.scalar_one_or_none()

        if not subscription:
            raise ValueError("Subscription not found")

        feed_id = subscription.feed_id

        await self._preserve_shared_url_states(user_id, feed_id)

        # Delete the user's entry state for this feed.
        # This also cascades to UserEntryTag via relationship
        delete_user_entries_stmt = delete(UserEntry).where(
            UserEntry.user_id == user_id,
            UserEntry.entry_id.in_(select(Entry.id).where(Entry.feed_id == feed_id)),
        )
        await self.session.execute(delete_user_entries_stmt)

        # Delete the subscription.
        await self.session.delete(subscription)

        # Check if the feed has other subscribers.
        orphaned_feed_id, entry_ids = await self._cleanup_orphan_feed(feed_id)

        await self.session.commit()
        return orphaned_feed_id, entry_ids

    async def _preserve_shared_url_states(self, user_id: str, feed_id: str) -> None:
        """Retain authoritative URL state on an entry in a surviving subscription."""
        result = await self.session.execute(
            select(UserEntry, Entry.url)
            .join(Entry, Entry.id == UserEntry.entry_id)
            .where(
                UserEntry.user_id == user_id,
                Entry.feed_id == feed_id,
                Entry.url != "",
                UserEntry.id == url_user_entry_id(user_id),
            )
        )
        for state, url in result.all():
            target_id = await self.session.scalar(
                select(Entry.id)
                .join(Subscription, Subscription.feed_id == Entry.feed_id)
                .where(
                    Subscription.user_id == user_id,
                    Entry.feed_id != feed_id,
                    Entry.url == url,
                )
                .order_by(Subscription.created_at, Entry.created_at, Entry.id)
                .limit(1)
            )
            if target_id is None:
                continue
            target = await self.session.scalar(
                select(UserEntry).where(
                    UserEntry.user_id == user_id, UserEntry.entry_id == target_id
                )
            )
            if target is None:
                target = UserEntry(user_id=user_id, entry_id=target_id)
                self.session.add(target)
            target.is_read = state.is_read
            target.manual_unread = state.manual_unread
            target.is_liked = state.is_liked
            target.read_later = state.read_later
            target.read_later_until = state.read_later_until
            target.read_at = state.read_at
            target.liked_at = state.liked_at
            # Supersede every legacy row for this URL. A wall-clock stamp can
            # land behind the database clock that just updated the source row.
            target.updated_at = max(
                datetime.now(UTC),
                state.updated_at + timedelta(microseconds=1),
            )
        await self.session.flush()

    async def _cleanup_orphan_feed(self, feed_id: str) -> tuple[str | None, list[str]]:
        """
        Delete a feed if it has no subscribers.

        This also deletes all entries via CASCADE, which will need
        to be cleaned up from Milvus separately.

        Args:
            feed_id: Feed identifier.

        Returns:
            Tuple of (feed_id, entry_ids) if deleted, (None, []) if still has subscribers.
            entry_ids are needed for Milvus embedding cleanup.
        """
        # Count remaining subscriptions for this feed
        count_stmt = select(func.count(Subscription.id)).where(Subscription.feed_id == feed_id)
        result = await self.session.execute(count_stmt)
        count = result.scalar() or 0

        if count == 0:
            # No more subscribers - get entry IDs before deleting
            entry_stmt = select(Entry.id).where(Entry.feed_id == feed_id)
            entry_result = await self.session.execute(entry_stmt)
            entry_ids = [row[0] for row in entry_result.all()]

            # Delete the feed (entries cascade)
            feed_stmt = select(Feed).where(Feed.id == feed_id)
            feed_result = await self.session.execute(feed_stmt)
            feed = feed_result.scalar_one_or_none()
            if feed:
                if feed.source_type == FeedSourceType.VIRTUAL.value and feed.owner_user_id:
                    await APITokenService(self.session).prune_feed_from_tokens(
                        feed.owner_user_id, feed.id
                    )
                if entry_ids:
                    await self.session.execute(
                        pg_insert(VectorCleanupPending)
                        .values(
                            [{"entry_id": entry_id, "feed_id": feed_id} for entry_id in entry_ids]
                        )
                        .on_conflict_do_nothing(index_elements=[VectorCleanupPending.entry_id])
                    )
                await self.session.delete(feed)
                return feed_id, entry_ids

        return None, []

    async def get_article_fetch_rules(
        self, subscription_id: str, user_id: str
    ) -> ArticleFetchRuleResponse:
        sub = await self.session.scalar(
            select(Subscription).where(
                Subscription.id == subscription_id, Subscription.user_id == user_id
            )
        )
        if sub is None:
            raise ValueError("Subscription not found")

        rules = dict(sub.article_fetch_rules or {})
        rules.pop("headless", None)
        rules["has_headers"] = bool(rules.pop("headers", None))
        rules["has_cookie"] = bool(rules.pop("cookie", None))
        return ArticleFetchRuleResponse.model_validate(rules)

    async def update_subscription(
        self,
        subscription_id: str,
        user_id: str,
        custom_title: str | None | object = UNSET,
        folder_id: str | None | object = UNSET,
        *,
        article_fetch_rules: ArticleFetchRuleUpdate | None = None,
        auto_read_ads: bool | None = None,
    ) -> SubscriptionResponse:
        """
        Update subscription settings.

        Args:
            subscription_id: Subscription identifier.
            user_id: User identifier for authorization.
            custom_title: Custom title override. None clears the title.
            folder_id: Folder to move subscription to. None removes from folder.
                       Use UNSET sentinel to keep unchanged.

        Returns:
            Updated subscription response.

        Raises:
            ValueError: If subscription not found or unauthorized.
        """
        stmt = (
            select(Subscription)
            .where(Subscription.id == subscription_id, Subscription.user_id == user_id)
            .options(selectinload(Subscription.feed))
        )
        if article_fetch_rules is not None or auto_read_ads is not None:
            stmt = stmt.with_for_update()
        result = await self.session.execute(stmt)
        subscription = result.scalar_one_or_none()

        if not subscription:
            raise ValueError("Subscription not found")

        if custom_title is not UNSET:
            subscription.custom_title = custom_title  # type: ignore[assignment]

        if auto_read_ads is not None:
            self._set_auto_read_ads([subscription], auto_read_ads)

        # Only update folder_id if explicitly provided (not the sentinel)
        if folder_id is not UNSET:
            await self._validate_folder(user_id, folder_id)  # type: ignore[arg-type]
            subscription.folder_id = folder_id  # type: ignore[assignment]

        if article_fetch_rules is not None:
            previous = subscription.article_fetch_rules or {}
            rules = article_fetch_rules.model_dump(exclude={"headers", "cookie"})
            # Moving the credential scope requires explicit re-entry of credentials.
            same_origin = rules["request_origin"] == previous.get("request_origin")
            if "headers" in article_fetch_rules.model_fields_set:
                rules["headers"] = {
                    name: value.get_secret_value()
                    for name, value in (article_fetch_rules.headers or {}).items()
                }
            elif same_origin and previous.get("headers"):
                rules["headers"] = previous["headers"]
            if "cookie" in article_fetch_rules.model_fields_set:
                rules["cookie"] = (
                    article_fetch_rules.cookie.get_secret_value()
                    if article_fetch_rules.cookie is not None
                    else None
                )
            elif same_origin and previous.get("cookie"):
                rules["cookie"] = previous["cookie"]

            subscription.article_fetch_rules = rules if any(rules.values()) else None

        await self.session.commit()

        # Reload with feed
        stmt = (
            select(Subscription)
            .where(Subscription.id == subscription_id)
            .options(selectinload(Subscription.feed))
        )
        result = await self.session.execute(stmt)
        subscription = result.scalar_one()

        return SubscriptionResponse.model_validate(subscription)

    @staticmethod
    def _set_auto_read_ads(subscriptions: list[Subscription], enabled: bool) -> None:
        enabled_since = datetime.now(UTC) if enabled else None
        for subscription in subscriptions:
            if subscription.auto_read_ads != enabled:
                subscription.auto_read_ads_since = enabled_since

    async def batch_update_automation(
        self, subscription_ids: set[str], user_id: str, *, auto_read_ads: bool
    ) -> None:
        subscriptions = list(
            await self.session.scalars(
                select(Subscription)
                .where(Subscription.user_id == user_id, Subscription.id.in_(subscription_ids))
                .order_by(Subscription.id)
                .with_for_update()
            )
        )
        if len(subscriptions) != len(subscription_ids):
            raise ValueError("Subscription not found")
        self._set_auto_read_ads(subscriptions, auto_read_ads)
        await self.session.commit()

    async def batch_delete_subscriptions(
        self, subscription_ids: list[str], user_id: str
    ) -> tuple[int, int, dict[str, list[str]]]:
        """
        Delete multiple subscriptions at once, with cleanup.

        This method performs the same cleanup as delete_subscription for each
        subscription, including UserEntry cleanup and orphan feed deletion.

        Args:
            subscription_ids: List of subscription identifiers.
            user_id: User identifier for authorization.

        Returns:
            Tuple of (deleted_count, failed_count, orphaned_feeds).
            orphaned_feeds is a dict mapping feed_id to list of entry_ids
            for feeds that were deleted because they no longer have any subscribers.
        """
        await lock_user_entry_state(self.session, user_id)
        deleted_count = 0
        failed_count = 0
        feeds_to_check: list[str] = []

        for subscription_id in subscription_ids:
            stmt = select(Subscription).where(
                Subscription.id == subscription_id, Subscription.user_id == user_id
            )
            result = await self.session.execute(stmt)
            subscription = result.scalar_one_or_none()

            if subscription:
                feed_id = subscription.feed_id

                await self._preserve_shared_url_states(user_id, feed_id)

                # Delete the user's entry state for this feed.
                delete_user_entries_stmt = delete(UserEntry).where(
                    UserEntry.user_id == user_id,
                    UserEntry.entry_id.in_(select(Entry.id).where(Entry.feed_id == feed_id)),
                )
                await self.session.execute(delete_user_entries_stmt)

                # Delete the subscription.
                await self.session.delete(subscription)
                deleted_count += 1

                # Track feed_id for orphan check later (after all deletions)
                if feed_id not in feeds_to_check:
                    feeds_to_check.append(feed_id)
            else:
                failed_count += 1

        # Clean up orphaned feeds.
        orphaned_feeds: dict[str, list[str]] = {}
        for feed_id in feeds_to_check:
            orphaned_feed_id, entry_ids = await self._cleanup_orphan_feed(feed_id)
            if orphaned_feed_id:
                orphaned_feeds[orphaned_feed_id] = entry_ids

        await self.session.commit()
        return deleted_count, failed_count, orphaned_feeds
