"""Tests for public machine-readable API documentation (llms.txt) endpoints."""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient

from glean_api.main import create_app
from glean_core.schemas import (
    CreateVirtualFeedRequest,
    IngestEntryRequest,
    VirtualFeedIngestConfig,
)
from glean_database.models import APITokenScope


@pytest.mark.asyncio
async def test_all_api_llms_txt_documents_all_external_apis() -> None:
    """GET /api/llms.txt returns public plain-text Markdown covering all open APIs."""
    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://glean.local",
    ) as client:
        response = await client.get("/api/llms.txt")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    assert "max-age=" in response.headers.get("cache-control", "")

    body = response.text
    assert "# Glean External APIs" in body
    assert "http://glean.local/docs/api" in body
    assert "http://glean.local/api/ingest/llms.txt" in body
    assert "http://glean.local/mcp/mcp" in body
    assert "/api/extension/bookmarks" in body
    assert "/api/greader.php" in body
    assert "/api/fever/" in body
    assert "/api/health" in body

    for scope in APITokenScope:
        assert scope.value in body


@pytest.mark.asyncio
async def test_ingest_llms_txt_documents_all_endpoints_and_schema_fields() -> None:
    """GET /api/ingest/llms.txt stays aligned with Ingest API routes and Pydantic schemas."""
    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://glean.local",
    ) as client:
        response = await client.get("/api/ingest/llms.txt")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")

    body = response.text
    assert "# Glean Virtual Feed Ingest API" in body
    assert "http://glean.local/api/llms.txt" in body
    assert "http://glean.local/docs/api#ingest" in body
    assert "POST http://glean.local/api/ingest/entries" in body
    assert "POST http://glean.local/api/ingest/feeds/{feed_id}/entries" in body
    assert "POST http://glean.local/api/ingest/feeds/{feed_id}/entries/batch" in body
    assert "DELETE http://glean.local/api/ingest/feeds/{feed_id}/entries/{entry_id}" in body
    assert "POST http://glean.local/api/ingest/feeds" in body
    assert "PATCH http://glean.local/api/ingest/feeds/{feed_id}" in body
    assert "DELETE http://glean.local/api/ingest/feeds/{feed_id}" in body
    assert "Idempotency-Key" in body
    assert 'extra="forbid"' in body

    for field_name in IngestEntryRequest.model_fields:
        assert f"`{field_name}`" in body
    for field_name in CreateVirtualFeedRequest.model_fields:
        assert f"`{field_name}`" in body
    for field_name in VirtualFeedIngestConfig.model_fields:
        assert f"`{field_name}`" in body


@pytest.mark.asyncio
async def test_llms_txt_respects_safe_forwarded_headers_and_ignores_invalid_values() -> None:
    """Base URL uses valid X-Forwarded-* headers and safely ignores malformed headers."""
    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://internal:8000",
    ) as client:
        forwarded = await client.get(
            "/api/ingest/llms.txt",
            headers={
                "X-Forwarded-Proto": "https, http",
                "X-Forwarded-Host": "reader.example.com:8443, internal:8000",
            },
        )
        malformed = await client.get(
            "/api/ingest/llms.txt",
            headers={
                "X-Forwarded-Proto": "javascript",
                "X-Forwarded-Host": "evil.example/injected",
            },
        )

    assert forwarded.status_code == 200
    assert "https://reader.example.com:8443/api/ingest" in forwarded.text
    assert "https://reader.example.com:8443/api/llms.txt" in forwarded.text

    assert malformed.status_code == 200
    assert "javascript://" not in malformed.text
    assert "evil.example/injected" not in malformed.text
    assert "http://internal:8000/api/ingest" in malformed.text
