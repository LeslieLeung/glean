"""
Bookmark metadata fetching tasks.

Background tasks for fetching webpage title, description, and full content for URL bookmarks.
"""

import os
from typing import Any

from sqlalchemy import select

from glean_core import get_logger
from glean_database.models import Bookmark
from glean_database.session import get_session_context
from glean_rss import DEFAULT_PAGE_USER_AGENT, FetchOptions, fetch_page_content

logger = get_logger(__name__)

# Default user agent to avoid being blocked
USER_AGENT = DEFAULT_PAGE_USER_AGENT


async def fetch_bookmark_metadata_task(
    _ctx: dict[str, Any], bookmark_id: str
) -> dict[str, str | int | None]:
    """Fetch content without overwriting edits made while the request was in flight."""
    async with get_session_context() as session:
        bookmark = await session.get(Bookmark, bookmark_id, with_for_update=True)
        if not bookmark or not bookmark.url or bookmark.snapshot_status == "done":
            return {"status": "skipped"}
        url = bookmark.url
        bookmark.snapshot_status = "processing"
        await session.commit()
        title = description = content = None
        failed = False
        try:
            page = await fetch_page_content(
                url,
                FetchOptions(
                    firecrawl_url=os.getenv("GLEAN_FIRECRAWL_URL"),
                    firecrawl_token=os.getenv("GLEAN_FIRECRAWL_TOKEN"),
                    renderer_url=os.getenv("GLEAN_ARTICLE_RENDERER_URL"),
                    user_agent=USER_AGENT,
                ),
            )
            if page is None:
                failed = True
            else:
                title = page.title
                description = page.excerpt
                content = page.content
        except Exception:
            logger.exception("Failed to fetch bookmark content", extra={"bookmark_id": bookmark_id})
            failed = True
        # Re-read under a lock after network I/O; concurrent edits and deletion win.
        bookmark = await session.scalar(
            select(Bookmark)
            .where(Bookmark.id == bookmark_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if not bookmark or bookmark.snapshot_status == "done":
            return {"status": "skipped"}
        if title and not bookmark.title_edited:
            bookmark.title = title[:500]
        if description and not bookmark.excerpt_edited:
            bookmark.excerpt = description
        if content and not bookmark.content:
            bookmark.content = content
        bookmark.snapshot_status = "failed" if failed else "done"
        return {"status": "error" if failed else "success", "bookmark_id": bookmark_id}
