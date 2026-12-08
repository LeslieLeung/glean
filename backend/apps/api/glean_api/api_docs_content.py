"""Machine-readable API documentation (llms.txt) builders for Glean external APIs."""

from __future__ import annotations

import re

from fastapi import Request

_HOST_RE = re.compile(r"^[A-Za-z0-9.\-:\[\]]+$")


def resolve_public_base_url(request: Request) -> str:
    """Resolve the public base URL for links inside generated documentation.

    Respects ``X-Forwarded-Proto`` and ``X-Forwarded-Host`` when present and
    syntactically safe, falling back to the incoming request URL.
    """
    raw_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    scheme = raw_proto if raw_proto in {"http", "https"} else request.url.scheme

    raw_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip()
    if raw_host and _HOST_RE.match(raw_host):
        host = raw_host
    else:
        fallback_host = request.headers.get("host", "").strip()
        host = (
            fallback_host if fallback_host and _HOST_RE.match(fallback_host) else request.url.netloc
        )

    return f"{scheme}://{host}".rstrip("/")


def render_ingest_llms_txt(base_url: str, version: str) -> str:
    """Render focused llms.txt Markdown documentation for the Virtual Feed Ingest API."""
    clean_base = base_url.rstrip("/")
    ingest_base = f"{clean_base}/api/ingest"

    return f"""# Glean Virtual Feed Ingest API

> Push HTML, Markdown, or plain-text entries from bots, scripts, or AI agents into creator-private virtual feeds in Glean (v{version}).

- Full external API docs (all Glean APIs): {clean_base}/api/llms.txt
- Human-readable API docs: {clean_base}/api-docs#ingest
- Ingest API Base URL: {ingest_base}

## Authentication & Scopes

Send a personal API token (created in **Settings -> API Tokens**, prefixed with `glean_`) as a Bearer token:

```http
Authorization: Bearer <GLEAN_API_TOKEN>
Content-Type: application/json
```

Required scopes:
- `feeds:ingest` — push entries (`POST`), batch push (`POST`), and delete entries (`DELETE`) in authorized virtual feeds.
- `feeds:manage` — create (`POST`), update (`PATCH`), and delete (`DELETE`) creator-private virtual feeds.

Feed scoping (`scoped_feed_ids`):
- A token with `feeds:ingest` may be restricted to specific virtual feed IDs (`scoped_feed_ids`) or allowed to target all owned virtual feeds (`scoped_feed_ids = null`).
- When a token is scoped to **exactly one** virtual feed, you can use the shorthand endpoint `POST {ingest_base}/entries` without passing `feed_id`.
- Otherwise, pass `{{feed_id}}` explicitly via `POST {ingest_base}/feeds/{{feed_id}}/entries`.

## Rate Limits & Validation Rules

- **Rate limit**: `60 requests / minute` per API token on entry ingestion endpoints (`/entries`, `/feeds/{{feed_id}}/entries`, `/feeds/{{feed_id}}/entries/batch`). Exceeding this returns `429 Too Many Requests`.
- **Strict JSON schemas**: Request models use `extra="forbid"`. Unknown or misspelled JSON fields fail with `422 Unprocessable Entity`.
- **Content sanitization**:
  - `content_format: "html"` (default): sanitized server-side (relative URLs resolved against `url` when provided).
  - `content_format: "markdown"`: rendered with CommonMark (+ tables & strikethrough), then sanitized.
  - `content_format: "text"`: blank-line paragraphs converted to `<p>` with `<br>` line breaks, then sanitized.
- **Auto summary**: If `summary` is omitted, Glean generates a plain-text excerpt (up to 300 characters) from rendered `content`.

## Deduplication, Idempotency & Upsert

Each entry in a virtual feed is uniquely identified by `(feed_id, guid)`.
The entry `guid` is chosen in this priority order:
1. `external_id` field in the JSON body (max 500 chars)
2. `Idempotency-Key` HTTP header (single-entry endpoints only, truncated to 500 chars)
3. Server-generated UUID (always creates a new entry)

When an entry with the same `(feed_id, guid)` already exists:
- `upsert: false` (default): returns HTTP `200 OK` with `"status": "duplicate"` and leaves the existing entry unchanged.
- `upsert: true`: updates the existing entry in place and returns HTTP `200 OK` with `"status": "updated"`.
- New entry: returns HTTP `201 Created` with `"status": "created"`.

## Entry Ingestion Endpoints (`feeds:ingest`)

### 1. Push Single Entry (Single-Feed Scoped Token Shorthand)

`POST {ingest_base}/entries`

Requires `feeds:ingest` and a token scoped to **exactly one** virtual feed (otherwise returns `400 Bad Request`).
Optional header: `Idempotency-Key: <string>`.

### 2. Push Single Entry (Explicit Feed)

`POST {ingest_base}/feeds/{{feed_id}}/entries`

Requires `feeds:ingest` and authorization for `{{feed_id}}` (UUID).
Optional header: `Idempotency-Key: <string>`.

#### Request Body (`IngestEntryRequest`, `extra="forbid"`)

| Field | Type | Required | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `title` | string | Yes | 1..1000 chars, non-blank | Entry title |
| `content` | string \\| null | No | max 512,000 chars, default `null` | Entry body in `content_format` |
| `content_format` | `"html"` \\| `"markdown"` \\| `"text"` | No | default `"html"` | How to parse `content` before sanitization |
| `summary` | string \\| null | No | max 4000 chars, default `null` | Short summary; auto-generated from content if omitted |
| `url` | string \\| null | No | valid `http://` or `https://` URL without credentials, max 2000 chars | Source link for the entry |
| `author` | string \\| null | No | max 200 chars, default `null` | Author name (falls back to feed `ingest_config.default_author`) |
| `external_id` | string \\| null | No | max 500 chars, default `null` | Stable deduplication/upsert key (maps to `guid`) |
| `published_at` | string (ISO-8601) \\| null | No | default current UTC time | Publication timestamp |
| `fetch_fulltext` | boolean \\| null | No | default `null` (inherits feed `auto_fetch_fulltext`) | If `true` and `content` is empty while `url` is set, queue full-text fetching |
| `upsert` | boolean | No | default `false` | Update existing entry if `external_id` / `Idempotency-Key` already exists |

#### Response (`201 Created` or `200 OK`)

```json
{{
  "entry_id": "550e8400-e29b-41d4-a716-446655440000",
  "feed_id": "11111111-2222-3333-4444-555555555555",
  "guid": "digest-2026-12-08",
  "status": "created",
  "title": "Daily Research Digest",
  "url": "https://example.com/digest",
  "published_at": "2026-12-08T08:00:00Z"
}}
```

`status` is one of `"created"`, `"updated"`, or `"duplicate"`.

### 3. Batch Push Entries

`POST {ingest_base}/feeds/{{feed_id}}/entries/batch`

Requires `feeds:ingest` and authorization for `{{feed_id}}`.

#### Request Body (`IngestBatchRequest`, `extra="forbid"`)

```json
{{
  "entries": [
    {{
      "title": "Item 1",
      "content": "# Heading\\n\\nMarkdown body.",
      "content_format": "markdown",
      "external_id": "item-1",
      "upsert": true
    }}
  ]
}}
```

- `entries`: array of 1..50 `IngestEntryRequest` objects.

#### Response (`200 OK`)

```json
{{
  "feed_id": "11111111-2222-3333-4444-555555555555",
  "created": 1,
  "updated": 0,
  "duplicates": 0,
  "items": [
    {{
      "entry_id": "...",
      "feed_id": "...",
      "guid": "item-1",
      "status": "created",
      "title": "Item 1",
      "url": "",
      "published_at": "2026-12-08T08:00:00Z"
    }}
  ]
}}
```

### 4. Delete an Ingested Entry

`DELETE {ingest_base}/feeds/{{feed_id}}/entries/{{entry_id}}`

Requires `feeds:ingest` and authorization for `{{feed_id}}`. Returns `204 No Content`.

## Virtual Feed Management Endpoints (`feeds:manage`)

### 5. Create Virtual Feed

`POST {ingest_base}/feeds`

Requires `feeds:manage`. Returns `201 Created` with subscription & feed metadata (including `feed_id`).

#### Request Body (`CreateVirtualFeedRequest`, `extra="forbid"`)

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `title` | string | Yes | 1..500 chars, non-blank |
| `description` | string \\| null | No | max 2000 chars |
| `icon_url` | string \\| null | No | http(s) URL, max 500 chars |
| `site_url` | string \\| null | No | http(s) URL, max 2000 chars |
| `language` | string \\| null | No | max 10 chars |
| `folder_id` | string \\| null | No | existing folder UUID |
| `ingest_config` | object \\| null | No | See `VirtualFeedIngestConfig` below |

`VirtualFeedIngestConfig` (`extra="forbid"`):
- `default_author` (`string | null`, max 200)
- `enable_embedding` (`boolean`, default `true`) — vectorize entries for Smart Feed ranking
- `skip_classification` (`boolean`, default `true`) — skip AI content classification
- `auto_fetch_fulltext` (`boolean`, default `false`) — fetch full article when `content` is empty and `url` is set
- `retention_max_entries` (`integer | null`, 10..50000) — keep only the newest N entries

### 6. Update Virtual Feed

`PATCH {ingest_base}/feeds/{{feed_id}}`

Requires `feeds:manage`. Accepts any subset of `title`, `description`, `icon_url`, `site_url`, `language`, `ingest_config` (`extra="forbid"`). Returns `200 OK`.

### 7. Delete Virtual Feed

`DELETE {ingest_base}/feeds/{{feed_id}}`

Requires `feeds:manage`. Returns `204 No Content`.

## Examples

### Single Markdown Entry (with Idempotency & Upsert)

```bash
curl -X POST "{ingest_base}/entries" \\
  -H "Authorization: Bearer YOUR_API_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{{
    "title": "Daily Research Digest",
    "content": "## Key Takeaways\\n\\n- Point 1\\n- Point 2",
    "content_format": "markdown",
    "url": "https://example.com/digest-2026-12-08",
    "author": "Research Bot",
    "external_id": "digest-2026-12-08",
    "upsert": true
  }}'
```

## Error Codes

| HTTP Status | Meaning | Common Cause |
| :--- | :--- | :--- |
| `400 Bad Request` | Invalid request semantics | Calling `POST /api/ingest/entries` with a token not scoped to exactly one virtual feed |
| `401 Unauthorized` | Invalid or missing token | Missing `Authorization: Bearer ...` header, revoked or expired token |
| `403 Forbidden` | Insufficient permissions | Token lacks `feeds:ingest` / `feeds:manage`, or `feed_id` is outside `scoped_feed_ids` |
| `404 Not Found` | Resource not found | Virtual feed or entry does not exist or is not owned by the token user |
| `422 Unprocessable Entity` | Validation error | Unknown JSON field (`extra="forbid"`), invalid UUID/URL, empty title, or >50 batch items |
| `429 Too Many Requests` | Rate limit exceeded | More than 60 ingest requests per minute for this token |
"""


def render_full_llms_txt(base_url: str, version: str) -> str:
    """Render complete llms.txt Markdown documentation for all external Glean APIs."""
    clean_base = base_url.rstrip("/")

    return f"""# Glean External APIs

> Self-hosted RSS reader and personal knowledge tool — machine-readable documentation for all public and API-token external integrations (v{version}).

- Human-readable API documentation: {clean_base}/api-docs
- Focused Virtual Feed Ingest API docs: {clean_base}/api/ingest/llms.txt
- Server Base URL: {clean_base}

## Authentication & API Token Scopes

Create scoped personal API tokens in **Settings -> API Tokens** (tokens start with `glean_`).

| Scope | Used By | Capabilities |
| :--- | :--- | :--- |
| `feeds:ingest` | Ingest API, MCP | Push, batch push, and delete entries in authorized virtual feeds (optionally restricted via `scoped_feed_ids`) |
| `feeds:manage` | Ingest API, MCP | Create, update, and delete creator-private virtual feeds |
| `mcp:read` | MCP Server | Search, read, and list subscribed feeds and articles |
| `extension:write` | Browser Extension API | Verify connection, subscribe to feeds, and save bookmarks |
| `reader:sync` | FreshRSS / Google Reader, Fever v3 | Sync subscriptions, folders, Smart Feed, read state, and bookmarks |

---

## 1. Virtual Feed Ingest API

- **Base URL**: `{clean_base}/api/ingest`
- **Auth**: `Authorization: Bearer <GLEAN_API_TOKEN>`
- **Scopes**: `feeds:ingest` (entry writes/deletes), `feeds:manage` (virtual feed CRUD)
- **Full detailed spec (schemas, fields, deduplication, examples)**: {clean_base}/api/ingest/llms.txt

### Endpoints

| Method | Path | Scope | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/ingest/entries` | `feeds:ingest` | Push one entry using a token scoped to exactly one virtual feed (`Idempotency-Key` supported) |
| `POST` | `/api/ingest/feeds/{{feed_id}}/entries` | `feeds:ingest` | Push one entry into an explicit virtual feed (`Idempotency-Key` supported) |
| `POST` | `/api/ingest/feeds/{{feed_id}}/entries/batch` | `feeds:ingest` | Push 1..50 entries in one request (`{{"entries": [...]}}`) |
| `DELETE` | `/api/ingest/feeds/{{feed_id}}/entries/{{entry_id}}` | `feeds:ingest` | Delete an ingested entry (`204 No Content`) |
| `POST` | `/api/ingest/feeds` | `feeds:manage` | Create a creator-private virtual feed (`201 Created`) |
| `PATCH` | `/api/ingest/feeds/{{feed_id}}` | `feeds:manage` | Update virtual feed metadata or `ingest_config` |
| `DELETE` | `/api/ingest/feeds/{{feed_id}}` | `feeds:manage` | Delete an owned virtual feed (`204 No Content`) |

Key notes:
- Supports `content_format`: `"html"` (default), `"markdown"`, or `"text"`. All content is sanitized server-side.
- Strict schemas (`extra="forbid"`): unknown JSON properties return `422`.
- Deduplication uses `external_id` -> `Idempotency-Key` -> generated UUID. Set `"upsert": true` to update matching entries (`200 updated`) instead of returning `200 duplicate`.
- Rate limit: 60 requests/minute per token on entry ingestion endpoints.

---

## 2. MCP Server (AI Assistants)

- **Endpoint**: `{clean_base}/mcp/mcp` (Streamable HTTP MCP transport)
- **Auth**: `Authorization: Bearer <GLEAN_API_TOKEN>`
- **Scopes**: `mcp:read`, `feeds:ingest`, `feeds:manage`

### Client Configuration Example

```json
{{
  "mcpServers": {{
    "glean": {{
      "url": "{clean_base}/mcp/mcp",
      "headers": {{
        "Authorization": "Bearer YOUR_API_TOKEN"
      }}
    }}
  }}
}}
```

### Available MCP Tools

| Tool | Required Scope | Parameters | Description |
| :--- | :--- | :--- | :--- |
| `search_entries` | `mcp:read` | `query` (2..200 chars), `feed_id?`, `limit?` (1..100, default 20) | Search subscribed articles by keyword |
| `get_entry` | `mcp:read` | `entry_id` | Retrieve full sanitized article content and metadata |
| `list_entries_by_date` | `mcp:read` | `start_date` (`YYYY-MM-DD`), `end_date` (`YYYY-MM-DD`), `feed_id?`, `is_read?`, `limit?` (1..200, default 50) | List articles within a date range (max 365 days) |
| `list_subscriptions` | `mcp:read` or `feeds:ingest` | `folder_id?` | List subscriptions (tokens with only `feeds:ingest` see authorized virtual feeds only) |
| `push_to_virtual_feed` | `feeds:ingest` | `title`, `content?`, `content_format?`, `feed_id?`, `summary?`, `url?`, `author?`, `external_id?`, `published_at?`, `fetch_fulltext?`, `upsert?` | Push or upsert an entry into a virtual feed |
| `create_virtual_feed` | `feeds:manage` | `title`, `description?`, `folder_id?`, `default_author?`, `enable_embedding?`, `skip_classification?` | Create a new private virtual feed |

---

## 3. Browser Extension / Quick Capture API

- **Base URL**: `{clean_base}/api/extension`
- **Auth**: `Authorization: Bearer <GLEAN_API_TOKEN>`
- **Scope**: `extension:write`

| Method | Path | Request Body | Response | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/extension/connection` | None | `204 No Content` | Verify server URL and API token validity |
| `POST` | `/api/extension/subscriptions` | `{{"url": "https://..."}}` | `201 Created` | Discover and subscribe to a feed from a page or feed URL |
| `POST` | `/api/extension/bookmarks` | `{{"url": "https://...", "title": "Optional title"}}` | `201 Created` | Save a web page bookmark (triggers metadata & snapshot pipeline) |

Validation notes:
- `url` must be a valid `http(s)` URL (max 2048 chars) without embedded credentials.
- `title` (bookmarks) is optional, max 500 chars.

---

## 4. FreshRSS / Google Reader Sync API

- **Server URL**: `{clean_base}/api/greader.php`
- **Scope**: `reader:sync`
- **Compatible clients**: NetNewsWire, Reeder, Read You, FeedMe, Unread, NewsFlash

### Authentication Flow

1. `POST {clean_base}/api/greader.php/accounts/ClientLogin` (form-encoded `Email=<user email or account ID>&Passwd=<GLEAN_API_TOKEN>`)
   Returns `SID=...`, `LSID=null`, `Auth=<credential>`.
2. Pass `Authorization: GoogleLogin auth=<credential>` on all `/reader/api/0/...` requests.

### Supported Endpoints (`/api/greader.php/reader/api/0/...`)

- `GET /token` — obtain write action token (`T` parameter for mutations)
- `GET /user-info` — account metadata
- `GET /subscription/list` — subscribed feeds (includes Smart feed)
- `GET /tag/list` — folders and labels
- `GET /unread-count` — unread counts per stream
- `GET|POST /stream/items/ids` — list item IDs for a stream (`s`, `xt`, `n`, `c`, `r`, `ot`, `nt`)
- `GET /stream/contents/{{stream_id}}` — stream items with content
- `GET|POST /stream/items/contents` — fetch specific items by ID (`i`)
- `POST /edit-tag` — add/remove `read` or `starred` states (`i`, `a`, `r`, `T`)
- `POST /mark-all-as-read` — mark a stream as read (`s`, `ts`, `T`)

---

## 5. Fever v3 Sync API

- **Endpoint**: `{clean_base}/api/fever/` (also accepts `/api/fever` and `/api/fever.php`)
- **Method**: `POST` (`application/x-www-form-urlencoded`)
- **Scope**: `reader:sync`
- **Auth**: Form field `api_key = md5("<username>:<GLEAN_API_TOKEN>")` (hex lowercase), where `<username>` is your account email (or account ID if no email is set).

Supported query/form flags:
- `groups` — list folders (includes Smart group)
- `feeds` — list subscribed feeds (includes Smart feed)
- `unread_item_ids` — comma-separated unread item IDs
- `saved_item_ids` — comma-separated bookmarked/starred item IDs
- `items` — fetch items (supports `since_id`, `max_id`, `with_ids`, `feed_id`, `group_id`)
- `mark` — mark `item`, `feed`, or `group` as `read`, `unread`, `saved`, or `unsaved` (with `as`, `id`, optional `before`)

---

## 6. Health Check

- `GET {clean_base}/api/health` (no authentication required)
- Returns `200 OK` with `{{"status": "healthy", "version": "{version}"}}`, or `503 Service Unavailable` when dependencies are unavailable.
"""
