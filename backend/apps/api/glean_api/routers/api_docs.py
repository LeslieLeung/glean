"""Public machine-readable API documentation endpoints (llms.txt)."""

from fastapi import APIRouter, Request
from fastapi.responses import PlainTextResponse

from ..api_docs_content import (
    render_full_llms_txt,
    render_ingest_llms_txt,
    resolve_public_base_url,
)
from ..config import settings

router = APIRouter()

_DOCS_HEADERS = {
    "Cache-Control": "public, max-age=300",
}


@router.get("/llms.txt", response_class=PlainTextResponse)
async def get_all_api_llms_txt(request: Request) -> PlainTextResponse:
    """Return machine-readable Markdown documentation for all external Glean APIs."""
    base_url = resolve_public_base_url(request)
    content = render_full_llms_txt(base_url=base_url, version=settings.version)
    return PlainTextResponse(
        content=content,
        media_type="text/plain; charset=utf-8",
        headers=_DOCS_HEADERS,
    )


@router.get("/ingest/llms.txt", response_class=PlainTextResponse)
async def get_ingest_api_llms_txt(request: Request) -> PlainTextResponse:
    """Return focused machine-readable Markdown documentation for the Virtual Feed Ingest API."""
    base_url = resolve_public_base_url(request)
    content = render_ingest_llms_txt(base_url=base_url, version=settings.version)
    return PlainTextResponse(
        content=content,
        media_type="text/plain; charset=utf-8",
        headers=_DOCS_HEADERS,
    )
