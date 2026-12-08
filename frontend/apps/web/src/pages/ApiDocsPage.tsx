import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Alert, AlertDescription, Badge, Button, buttonVariants, cn } from '@glean/ui'
import {
  ArrowLeft,
  BookOpen,
  Bot,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Flame,
  HeartPulse,
  Info,
  Key,
  Puzzle,
  Rss,
  Webhook,
} from 'lucide-react'
import { useAuthStore } from '../stores/authStore'
import { useServerConfigStore } from '../stores/serverConfigStore'
import {
  buildIngestAgentInstruction,
  getAllApiLlmsUrl,
  getApiServerBaseUrl,
  getIngestLlmsUrl,
} from '../utils/apiDocs'

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

interface NavSection {
  id: string
  label: string
  icon: typeof BookOpen
}

const NAV_SECTIONS: NavSection[] = [
  { id: 'overview', label: 'Overview & Auth', icon: Key },
  { id: 'ingest', label: 'Virtual Feed Ingest', icon: Webhook },
  { id: 'mcp', label: 'MCP Server', icon: Bot },
  { id: 'extension', label: 'Browser Extension', icon: Puzzle },
  { id: 'freshrss', label: 'FreshRSS / Reader', icon: Rss },
  { id: 'fever', label: 'Fever v3', icon: Flame },
  { id: 'health', label: 'Health Check', icon: HeartPulse },
]

const METHOD_BADGE_CLASSES: Record<HttpMethod, string> = {
  GET: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
  POST: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  PATCH: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  DELETE: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
}

function useCopyState() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const copy = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        setCopiedKey(null)
        timerRef.current = null
      }, 2000)
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }, [])

  return { copiedKey, copy }
}

interface CodeBlockProps {
  title: string
  code: string
  copyKey: string
  copiedKey: string | null
  onCopy: (key: string, value: string) => Promise<void>
}

function CodeBlock({ title, code, copyKey, copiedKey, onCopy }: CodeBlockProps) {
  const isCopied = copiedKey === copyKey
  return (
    <div className="border-border/60 bg-muted/40 overflow-hidden rounded-xl border">
      <div className="border-border/60 flex items-center justify-between gap-2 border-b px-3.5 py-2">
        <span className="text-foreground text-xs font-medium">{title}</span>
        <Button
          variant="outline"
          size="xs"
          onClick={() => void onCopy(copyKey, code)}
          aria-label={`Copy ${title}`}
        >
          {isCopied ? (
            <>
              <Check className="text-emerald-600 dark:text-emerald-400" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>
      <pre className="text-muted-foreground overflow-x-auto p-3.5 font-mono text-xs leading-relaxed">
        {code}
      </pre>
    </div>
  )
}

interface EndpointRowProps {
  method: HttpMethod
  path: string
  scope?: string
  description: string
}

function EndpointRow({ method, path, scope, description }: EndpointRowProps) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              'inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold',
              METHOD_BADGE_CLASSES[method]
            )}
          >
            {method}
          </span>
          <code className="text-foreground font-mono text-xs font-medium break-all">{path}</code>
        </div>
        <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>
      </div>
      {scope && (
        <Badge variant="outline" size="sm" className="w-fit shrink-0 font-mono text-[11px]">
          {scope}
        </Badge>
      )}
    </div>
  )
}

/**
 * Standalone public API documentation page covering all open/external Glean APIs.
 */
export default function ApiDocsPage() {
  const location = useLocation()
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated)
  const desktopServerUrl = useServerConfigStore((state) => state.apiUrl)
  const { copiedKey, copy } = useCopyState()

  const serverBaseUrl = getApiServerBaseUrl(desktopServerUrl)
  const allLlmsUrl = getAllApiLlmsUrl(serverBaseUrl)
  const ingestLlmsUrl = getIngestLlmsUrl(serverBaseUrl)
  const ingestBaseUrl = `${serverBaseUrl}/api/ingest`
  const mcpUrl = `${serverBaseUrl}/mcp/mcp`
  const extensionBaseUrl = `${serverBaseUrl}/api/extension`
  const freshrssUrl = `${serverBaseUrl}/api/greader.php`
  const feverUrl = `${serverBaseUrl}/api/fever/`
  const healthUrl = `${serverBaseUrl}/api/health`

  const ingestAgentInstruction = useMemo(
    () => buildIngestAgentInstruction(serverBaseUrl),
    [serverBaseUrl]
  )

  const ingestSingleCurl = useMemo(
    () =>
      `curl -X POST "${ingestBaseUrl}/entries" \\\n  -H "Authorization: Bearer YOUR_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(
        {
          title: 'Daily Research Digest',
          content: '## Key Takeaways\\n\\n- Point 1\\n- Point 2',
          content_format: 'markdown',
          url: 'https://example.com/digest-2026-12-08',
          author: 'Research Bot',
          external_id: 'digest-2026-12-08',
          upsert: true,
        },
        null,
        2
      )}'`,
    [ingestBaseUrl]
  )

  const ingestBatchCurl = useMemo(
    () =>
      `curl -X POST "${ingestBaseUrl}/feeds/{feed_id}/entries/batch" \\\n  -H "Authorization: Bearer YOUR_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(
        {
          entries: [
            {
              title: 'Morning Briefing',
              content: '<p>Top updates from overnight runs.</p>',
              content_format: 'html',
              external_id: 'briefing-2026-12-08',
              upsert: true,
            },
          ],
        },
        null,
        2
      )}'`,
    [ingestBaseUrl]
  )

  const mcpConfigJson = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            glean: {
              url: mcpUrl,
              headers: {
                Authorization: 'Bearer YOUR_API_TOKEN',
              },
            },
          },
        },
        null,
        2
      ),
    [mcpUrl]
  )

  const extensionBookmarkCurl = useMemo(
    () =>
      `curl -X POST "${extensionBaseUrl}/bookmarks" \\\n  -H "Authorization: Bearer YOUR_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(
        {
          url: 'https://example.com/article',
          title: 'Interesting Article',
        },
        null,
        2
      )}'`,
    [extensionBaseUrl]
  )

  useEffect(() => {
    if (!location.hash) return
    const targetId = location.hash.replace(/^#/, '')
    const element = document.getElementById(targetId)
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [location.hash])

  return (
    <div className="bg-background text-foreground min-h-screen">
      {/* Top sticky header */}
      <header className="border-border/60 bg-background/90 sticky top-0 z-30 border-b backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              to={isAuthenticated ? '/settings?section=api-tokens' : '/login'}
              className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }), 'gap-1.5')}
            >
              <ArrowLeft />
              <span>{isAuthenticated ? 'Back to API Tokens' : 'Sign in'}</span>
            </Link>
            <span className="text-border hidden sm:inline">/</span>
            <div className="flex items-center gap-2">
              <img
                src={`${import.meta.env.BASE_URL}glean-logo.png`}
                alt=""
                className="size-5 rounded"
              />
              <span className="text-sm font-semibold tracking-tight">Glean API Documentation</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={allLlmsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants({ variant: 'outline', size: 'xs' }))}
            >
              <FileText />
              <span>llms.txt</span>
              <ExternalLink className="size-3 opacity-70" />
            </a>
            <Button
              variant="outline"
              size="xs"
              onClick={() => void copy('header-ingest-agent', ingestAgentInstruction)}
            >
              {copiedKey === 'header-ingest-agent' ? (
                <>
                  <Check className="text-emerald-600 dark:text-emerald-400" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Bot />
                  <span>Copy Ingest instruction</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        {/* Mobile anchor navigation */}
        <nav aria-label="API sections" className="mb-6 flex gap-1.5 overflow-x-auto pb-2 lg:hidden">
          {NAV_SECTIONS.map((section) => {
            const Icon = section.icon
            return (
              <a
                key={section.id}
                href={`#${section.id}`}
                className="border-border/60 bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors"
              >
                <Icon className="size-3.5" />
                <span>{section.label}</span>
              </a>
            )
          })}
        </nav>

        <div className="grid gap-10 lg:grid-cols-[220px_minmax(0,1fr)]">
          {/* Desktop sticky TOC */}
          <aside className="hidden lg:block">
            <nav aria-label="API sections" className="sticky top-20 space-y-1">
              <p className="text-muted-foreground mb-2 px-2.5 text-xs font-semibold tracking-wider uppercase">
                On this page
              </p>
              {NAV_SECTIONS.map((section) => {
                const Icon = section.icon
                return (
                  <a
                    key={section.id}
                    href={`#${section.id}`}
                    className="text-muted-foreground hover:bg-muted/60 hover:text-foreground flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors"
                  >
                    <Icon className="size-4 shrink-0 opacity-75" />
                    <span className="truncate">{section.label}</span>
                  </a>
                )
              })}

              <div className="border-border/60 mt-4 space-y-1.5 border-t pt-4">
                <p className="text-muted-foreground px-2.5 text-xs font-semibold tracking-wider uppercase">
                  Machine-readable
                </p>
                <a
                  href={allLlmsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-foreground flex items-center justify-between rounded-lg px-2.5 py-1.5 font-mono text-xs transition-colors"
                >
                  <span>/api/llms.txt</span>
                  <ExternalLink className="size-3 opacity-60" />
                </a>
                <a
                  href={ingestLlmsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-foreground flex items-center justify-between rounded-lg px-2.5 py-1.5 font-mono text-xs transition-colors"
                >
                  <span>/api/ingest/llms.txt</span>
                  <ExternalLink className="size-3 opacity-60" />
                </a>
              </div>
            </nav>
          </aside>

          {/* Main documentation content */}
          <main className="min-w-0 space-y-12 pb-16">
            {/* Overview & Auth */}
            <section id="overview" className="scroll-mt-20 space-y-5">
              <div className="space-y-2">
                <Badge variant="secondary" size="sm">
                  External Integrations
                </Badge>
                <h1 className="text-foreground text-2xl font-bold tracking-tight sm:text-3xl">
                  Glean External API Reference
                </h1>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  Connect AI agents, bots, scripts, browser extensions, and third-party RSS readers
                  to your Glean server using scoped personal API tokens created under{' '}
                  <strong className="text-foreground font-medium">
                    Settings &rarr; API Tokens
                  </strong>
                  .
                </p>
              </div>

              {/* Base URL & llms.txt cards */}
              <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">Server Base URL</p>
                    <code className="text-foreground font-mono text-xs break-all">
                      {serverBaseUrl}
                    </code>
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    className="w-fit shrink-0"
                    onClick={() => void copy('base-url', serverBaseUrl)}
                  >
                    {copiedKey === 'base-url' ? (
                      <>
                        <Check className="text-emerald-600 dark:text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy />
                        <span>Copy</span>
                      </>
                    )}
                  </Button>
                </div>

                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">
                      Full External APIs (llms.txt for AI agents)
                    </p>
                    <code className="text-foreground font-mono text-xs break-all">
                      {allLlmsUrl}
                    </code>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <a
                      href={allLlmsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }))}
                    >
                      <span>Open</span>
                      <ExternalLink className="size-3" />
                    </a>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void copy('all-llms-url', allLlmsUrl)}
                    >
                      {copiedKey === 'all-llms-url' ? (
                        <>
                          <Check className="text-emerald-600 dark:text-emerald-400" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy />
                          <span>Copy URL</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">
                      Virtual Feed Ingest API (focused llms.txt)
                    </p>
                    <code className="text-foreground font-mono text-xs break-all">
                      {ingestLlmsUrl}
                    </code>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <a
                      href={ingestLlmsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }))}
                    >
                      <span>Open</span>
                      <ExternalLink className="size-3" />
                    </a>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void copy('ingest-llms-url', ingestLlmsUrl)}
                    >
                      {copiedKey === 'ingest-llms-url' ? (
                        <>
                          <Check className="text-emerald-600 dark:text-emerald-400" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy />
                          <span>Copy URL</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Token Scopes */}
              <div className="space-y-2.5">
                <h2 className="text-foreground text-base font-semibold">
                  Authentication &amp; Token Scopes
                </h2>
                <p className="text-muted-foreground text-sm">
                  API tokens start with <code className="text-foreground">glean_</code>. REST
                  endpoints and MCP accept{' '}
                  <code className="text-foreground">Authorization: Bearer &lt;API_TOKEN&gt;</code>.
                  FreshRSS and Fever use their protocol-specific login flows with the same token.
                </p>
                <div className="border-border/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/40 border-border/60 border-b">
                      <tr>
                        <th className="px-4 py-2.5 font-semibold">Scope</th>
                        <th className="px-4 py-2.5 font-semibold">Integrations</th>
                        <th className="px-4 py-2.5 font-semibold">Capabilities</th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/60 divide-y">
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">feeds:ingest</td>
                        <td className="text-muted-foreground px-4 py-2.5">Ingest API, MCP</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          Push, batch push, and delete entries in authorized virtual feeds
                          (optionally restricted via <code>scoped_feed_ids</code>).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">feeds:manage</td>
                        <td className="text-muted-foreground px-4 py-2.5">Ingest API, MCP</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          Create, update, and delete creator-private virtual feeds.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">mcp:read</td>
                        <td className="text-muted-foreground px-4 py-2.5">MCP Server</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          Search, retrieve full content, and list subscribed feeds and entries.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">extension:write</td>
                        <td className="text-muted-foreground px-4 py-2.5">Browser Extension API</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          Verify connection, discover &amp; subscribe to feeds, and save bookmarks.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">reader:sync</td>
                        <td className="text-muted-foreground px-4 py-2.5">FreshRSS, Fever v3</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          Sync subscriptions, folders, Smart Feed, read state, and starred items.
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 1. Virtual Feed Ingest API */}
            <section id="ingest" className="border-border/60 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Webhook className="text-primary size-5" />
                    <h2 className="text-foreground text-xl font-semibold tracking-tight">
                      Virtual Feed Ingest API
                    </h2>
                  </div>
                  <p className="text-muted-foreground text-sm">
                    Push HTML, Markdown, or plain-text entries from external bots, cron scripts, or
                    AI agents into creator-private virtual feeds.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => void copy('ingest-agent-instruction', ingestAgentInstruction)}
                  >
                    {copiedKey === 'ingest-agent-instruction' ? (
                      <>
                        <Check className="text-emerald-600 dark:text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Bot />
                        <span>Copy instruction for agents</span>
                      </>
                    )}
                  </Button>
                  <a
                    href={ingestLlmsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }))}
                  >
                    <FileText />
                    <span>ingest/llms.txt</span>
                    <ExternalLink className="size-3 opacity-70" />
                  </a>
                </div>
              </div>

              <Alert variant="info">
                <Info />
                <AlertDescription className="text-xs leading-relaxed">
                  <strong>Key rules:</strong> Rate limited to <strong>60 requests/minute</strong>{' '}
                  per token on entry ingestion endpoints. Request bodies use strict validation (
                  <code>extra=&quot;forbid&quot;</code>) so unknown fields return <code>422</code>.
                  Deduplication key priority is <code>external_id</code> &rarr;{' '}
                  <code>Idempotency-Key</code> header &rarr; server UUID. New entries return{' '}
                  <code>201 Created</code> (<code>status: &quot;created&quot;</code>); existing keys
                  return <code>200 OK</code> with <code>&quot;duplicate&quot;</code> or{' '}
                  <code>&quot;updated&quot;</code> (when <code>upsert: true</code>).
                </AlertDescription>
              </Alert>

              {/* Endpoints list */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">Endpoints</h3>
                <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/entries"
                    scope="feeds:ingest"
                    description="Push a single entry using a token scoped to exactly one virtual feed. Supports optional Idempotency-Key header."
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds/{feed_id}/entries"
                    scope="feeds:ingest"
                    description="Push a single entry into a specific owned virtual feed (UUID). Supports optional Idempotency-Key header."
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds/{feed_id}/entries/batch"
                    scope="feeds:ingest"
                    description="Push 1 to 50 entries in a single request body ({ entries: [...] })."
                  />
                  <EndpointRow
                    method="DELETE"
                    path="/api/ingest/feeds/{feed_id}/entries/{entry_id}"
                    scope="feeds:ingest"
                    description="Delete an ingested entry from an authorized virtual feed. Returns 204 No Content."
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds"
                    scope="feeds:manage"
                    description="Create a new creator-private virtual feed with optional ingest_config. Returns 201 Created."
                  />
                  <EndpointRow
                    method="PATCH"
                    path="/api/ingest/feeds/{feed_id}"
                    scope="feeds:manage"
                    description="Update metadata or ingest_config of an owned virtual feed."
                  />
                  <EndpointRow
                    method="DELETE"
                    path="/api/ingest/feeds/{feed_id}"
                    scope="feeds:manage"
                    description="Delete an owned virtual feed and schedule vector cleanup. Returns 204 No Content."
                  />
                </div>
              </div>

              {/* Request schema table */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">
                  IngestEntryRequest Body Fields
                </h3>
                <div className="border-border/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/40 border-border/60 border-b">
                      <tr>
                        <th className="px-4 py-2.5 font-semibold">Field</th>
                        <th className="px-4 py-2.5 font-semibold">Type</th>
                        <th className="px-4 py-2.5 font-semibold">Default / Constraints</th>
                        <th className="px-4 py-2.5 font-semibold">Description</th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/60 divide-y">
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">title *</td>
                        <td className="px-4 py-2 font-mono">string</td>
                        <td className="text-muted-foreground px-4 py-2">Required, 1..1000 chars</td>
                        <td className="text-muted-foreground px-4 py-2">Non-blank entry title.</td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">content</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">null, max 512,000 chars</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Entry body parsed according to <code>content_format</code> and sanitized
                          server-side.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">content_format</td>
                        <td className="px-4 py-2 font-mono">
                          &quot;html&quot; | &quot;markdown&quot; | &quot;text&quot;
                        </td>
                        <td className="text-muted-foreground px-4 py-2">&quot;html&quot;</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Markdown supports CommonMark, tables, and strikethrough.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">summary</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">null, max 4000 chars</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Optional short summary; auto-generated (up to 300 chars) if omitted.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">url</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          http(s) URL, max 2000 chars
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          Source URL (must not contain embedded credentials).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">author</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">null, max 200 chars</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Falls back to feed <code>ingest_config.default_author</code>.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">external_id</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">null, max 500 chars</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Stable deduplication / upsert key (maps to entry <code>guid</code>).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">published_at</td>
                        <td className="px-4 py-2 font-mono">ISO-8601 | null</td>
                        <td className="text-muted-foreground px-4 py-2">Current UTC time</td>
                        <td className="text-muted-foreground px-4 py-2">Publication timestamp.</td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">fetch_fulltext</td>
                        <td className="px-4 py-2 font-mono">boolean | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          null (inherits feed setting)
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          Fetch full article from <code>url</code> when <code>content</code> is
                          empty.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">upsert</td>
                        <td className="px-4 py-2 font-mono">boolean</td>
                        <td className="text-muted-foreground px-4 py-2">false</td>
                        <td className="text-muted-foreground px-4 py-2">
                          When <code>true</code>, updates an existing entry with the same{' '}
                          <code>external_id</code> / <code>Idempotency-Key</code>.
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Virtual Feed config note */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">
                  Virtual Feed Configuration (<code>ingest_config</code>)
                </h3>
                <p className="text-muted-foreground text-xs leading-relaxed">
                  When creating or updating a virtual feed with <code>feeds:manage</code>, pass{' '}
                  <code>title</code> (required on create, 1..500 chars) and optional{' '}
                  <code>description</code>, <code>icon_url</code>, <code>site_url</code>,{' '}
                  <code>language</code>, <code>folder_id</code> (create only), and{' '}
                  <code>ingest_config</code>: <code>default_author</code>,{' '}
                  <code>enable_embedding</code> (default <code>true</code>),{' '}
                  <code>skip_classification</code> (default <code>true</code>),{' '}
                  <code>auto_fetch_fulltext</code> (default <code>false</code>), and{' '}
                  <code>retention_max_entries</code> (10..50000).
                </p>
              </div>

              <div className="grid gap-4">
                <CodeBlock
                  title="Single Markdown Entry (cURL)"
                  code={ingestSingleCurl}
                  copyKey="ingest-single-curl"
                  copiedKey={copiedKey}
                  onCopy={copy}
                />
                <CodeBlock
                  title="Batch Push (cURL)"
                  code={ingestBatchCurl}
                  copyKey="ingest-batch-curl"
                  copiedKey={copiedKey}
                  onCopy={copy}
                />
              </div>

              {/* Error codes */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">Common Error Codes</h3>
                <div className="border-border/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/40 border-border/60 border-b">
                      <tr>
                        <th className="px-4 py-2 font-semibold">Status</th>
                        <th className="px-4 py-2 font-semibold">Cause</th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/60 divide-y">
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">400</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Calling <code>/api/ingest/entries</code> without a token scoped to exactly
                          one virtual feed.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">401</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Missing, invalid, expired, or revoked API token.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">403</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Token lacks <code>feeds:ingest</code> / <code>feeds:manage</code> or{' '}
                          <code>feed_id</code> is outside <code>scoped_feed_ids</code>.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">404</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Virtual feed or entry does not exist or is not owned by the token user.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">422</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Schema validation error (including unknown fields due to{' '}
                          <code>extra=&quot;forbid&quot;</code> or &gt;50 batch items).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">429</td>
                        <td className="text-muted-foreground px-4 py-2">
                          Exceeded 60 ingest requests per minute for this token.
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 2. MCP Server */}
            <section id="mcp" className="border-border/60 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Bot className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    MCP Server (AI Assistants)
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm">
                  Streamable HTTP Model Context Protocol server at{' '}
                  <code className="text-foreground">{mcpUrl}</code> authenticated with{' '}
                  <code className="text-foreground">Authorization: Bearer &lt;API_TOKEN&gt;</code>.
                </p>
              </div>

              <CodeBlock
                title="MCP Client Configuration (JSON)"
                code={mcpConfigJson}
                copyKey="mcp-config-json"
                copiedKey={copiedKey}
                onCopy={copy}
              />

              <div className="border-border/60 overflow-x-auto rounded-xl border">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/40 border-border/60 border-b">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">Tool</th>
                      <th className="px-4 py-2.5 font-semibold">Scope</th>
                      <th className="px-4 py-2.5 font-semibold">Parameters</th>
                      <th className="px-4 py-2.5 font-semibold">Description</th>
                    </tr>
                  </thead>
                  <tbody className="divide-border/60 divide-y">
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">search_entries</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        query, feed_id?, limit? (1..100)
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        Search subscribed articles by keyword.
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">get_entry</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">entry_id</td>
                      <td className="text-muted-foreground px-4 py-2">
                        Retrieve full sanitized article content and metadata.
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">list_entries_by_date</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        start_date, end_date, feed_id?, is_read?, limit? (1..200)
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        List articles in a YYYY-MM-DD range (max 365 days).
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">list_subscriptions</td>
                      <td className="px-4 py-2 font-mono">mcp:read | feeds:ingest</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">folder_id?</td>
                      <td className="text-muted-foreground px-4 py-2">
                        List feeds (ingest-only tokens see authorized virtual feeds only).
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">push_to_virtual_feed</td>
                      <td className="px-4 py-2 font-mono">feeds:ingest</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        title, content?, content_format?, feed_id?, external_id?, upsert?, ...
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        Push or upsert an entry into a virtual feed.
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">create_virtual_feed</td>
                      <td className="px-4 py-2 font-mono">feeds:manage</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        title, description?, folder_id?, default_author?, ...
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        Create a new creator-private virtual feed.
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            {/* 3. Browser Extension / Quick Capture API */}
            <section
              id="extension"
              className="border-border/60 scroll-mt-20 space-y-5 border-t pt-8"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Puzzle className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    Browser Extension / Quick Capture API
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm">
                  Lightweight endpoints for subscribing to feeds and bookmarking pages using a
                  Bearer API token with the <code className="text-foreground">extension:write</code>{' '}
                  scope.
                </p>
              </div>

              <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="GET"
                  path="/api/extension/connection"
                  scope="extension:write"
                  description="Verify server reachability and token validity. Returns 204 No Content."
                />
                <EndpointRow
                  method="POST"
                  path="/api/extension/subscriptions"
                  scope="extension:write"
                  description="Discover and subscribe to a feed from a page or feed URL ({ url }). Returns 201 Created."
                />
                <EndpointRow
                  method="POST"
                  path="/api/extension/bookmarks"
                  scope="extension:write"
                  description="Bookmark a web page ({ url, title? }) and trigger the metadata and snapshot pipeline. Returns 201 Created."
                />
              </div>

              <CodeBlock
                title="Save a Bookmark (cURL)"
                code={extensionBookmarkCurl}
                copyKey="extension-bookmark-curl"
                copiedKey={copiedKey}
                onCopy={copy}
              />
            </section>

            {/* 4. FreshRSS / Google Reader Sync API */}
            <section
              id="freshrss"
              className="border-border/60 scroll-mt-20 space-y-5 border-t pt-8"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Rss className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    FreshRSS / Google Reader Sync API
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm">
                  Compatible with third-party RSS clients such as NetNewsWire, Reeder, Read You,
                  FeedMe, Unread, and NewsFlash. Base URL:{' '}
                  <code className="text-foreground">{freshrssUrl}</code> (requires{' '}
                  <code className="text-foreground">reader:sync</code> scope).
                </p>
              </div>

              <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="POST"
                  path="/api/greader.php/accounts/ClientLogin"
                  scope="reader:sync"
                  description="Form-encoded Email=<account email or ID>&Passwd=<API_TOKEN>. Returns Auth credential for Authorization: GoogleLogin auth=<credential>."
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/token"
                  scope="reader:sync"
                  description="Fetch write action token (T) required for state-mutating calls."
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/subscription/list"
                  scope="reader:sync"
                  description="List subscribed feeds (includes the Smart recommendation feed). Also supports /user-info, /tag/list, and /unread-count."
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/stream/items/ids"
                  scope="reader:sync"
                  description="List item IDs for a stream (also POST). Pair with /stream/contents/{stream_id} or /stream/items/contents."
                />
                <EndpointRow
                  method="POST"
                  path="/api/greader.php/reader/api/0/edit-tag"
                  scope="reader:sync"
                  description="Add/remove read or starred states on items. Also supports /mark-all-as-read."
                />
              </div>
            </section>

            {/* 5. Fever v3 Sync API */}
            <section id="fever" className="border-border/60 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Flame className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    Fever v3 Sync API
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm">
                  JSON synchronization endpoint at{' '}
                  <code className="text-foreground">{feverUrl}</code> (also accepts{' '}
                  <code className="text-foreground">/api/fever</code> and{' '}
                  <code className="text-foreground">/api/fever.php</code>). Authenticate via form
                  parameter{' '}
                  <code className="text-foreground">
                    api_key = md5(&quot;&lt;username&gt;:&lt;API_TOKEN&gt;&quot;)
                  </code>{' '}
                  using a token with the <code className="text-foreground">reader:sync</code> scope.
                </p>
              </div>

              <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="POST"
                  path="/api/fever/"
                  scope="reader:sync"
                  description="Supports query/form flags: groups, feeds, unread_item_ids, saved_item_ids, items (with since_id / max_id / with_ids / feed_id / group_id), and mark (item / feed / group as read, unread, saved, unsaved)."
                />
              </div>
            </section>

            {/* 6. Health Check */}
            <section id="health" className="border-border/60 scroll-mt-20 space-y-4 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <HeartPulse className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    Health Check
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm">
                  Public readiness probe for uptime monitors and reverse proxies:{' '}
                  <code className="text-foreground">{healthUrl}</code>.
                </p>
              </div>

              <div className="border-border/60 bg-card/40 overflow-hidden rounded-xl border">
                <EndpointRow
                  method="GET"
                  path="/api/health"
                  description="No authentication required. Returns 200 OK with { status: 'healthy', version } when database and active vector backend are ready, or 503 Service Unavailable otherwise."
                />
              </div>
            </section>
          </main>
        </div>
      </div>
    </div>
  )
}
