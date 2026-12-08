import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Alert, AlertDescription, Badge, Button, buttonVariants, cn } from '@glean/ui'
import { useTranslation, type Locale } from '@glean/i18n'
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
  Languages,
  Monitor,
  Moon,
  Puzzle,
  Rss,
  Sun,
  Webhook,
} from 'lucide-react'
import { useAuthStore } from '../stores/authStore'
import { useLanguageStore } from '../stores/languageStore'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { initializeTheme, useThemeStore, type Theme } from '../stores/themeStore'
import {
  buildIngestAgentInstruction,
  getAllApiLlmsUrl,
  getApiServerBaseUrl,
  getIngestLlmsUrl,
} from '../utils/apiDocs'

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

interface NavSection {
  id: string
  labelKey:
    | 'nav.overview'
    | 'nav.ingest'
    | 'nav.mcp'
    | 'nav.extension'
    | 'nav.freshrss'
    | 'nav.fever'
    | 'nav.health'
  icon: typeof BookOpen
}

const NAV_SECTIONS: NavSection[] = [
  { id: 'overview', labelKey: 'nav.overview', icon: Key },
  { id: 'ingest', labelKey: 'nav.ingest', icon: Webhook },
  { id: 'mcp', labelKey: 'nav.mcp', icon: Bot },
  { id: 'extension', labelKey: 'nav.extension', icon: Puzzle },
  { id: 'freshrss', labelKey: 'nav.freshrss', icon: Rss },
  { id: 'fever', labelKey: 'nav.fever', icon: Flame },
  { id: 'health', labelKey: 'nav.health', icon: HeartPulse },
]

const METHOD_BADGE_CLASSES: Record<HttpMethod, string> = {
  GET: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
  POST: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  PATCH: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  DELETE: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
}

const INLINE_CODE_CLASS =
  'bg-muted/70 text-foreground rounded px-1 py-0.5 font-mono text-[11px] break-all'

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
  copyLabel: string
  copiedLabel: string
  copyAriaLabel: string
}

function CodeBlock({
  title,
  code,
  copyKey,
  copiedKey,
  onCopy,
  copyLabel,
  copiedLabel,
  copyAriaLabel,
}: CodeBlockProps) {
  const isCopied = copiedKey === copyKey
  return (
    <div className="border-border/70 bg-card/70 overflow-hidden rounded-xl border">
      <div className="border-border/70 bg-muted/40 flex items-center justify-between gap-2 border-b px-3.5 py-2">
        <span className="text-foreground text-xs font-medium">{title}</span>
        <Button
          variant="outline"
          size="xs"
          onClick={() => void onCopy(copyKey, code)}
          aria-label={copyAriaLabel}
        >
          {isCopied ? (
            <>
              <Check className="text-success" />
              <span>{copiedLabel}</span>
            </>
          ) : (
            <>
              <Copy />
              <span>{copyLabel}</span>
            </>
          )}
        </Button>
      </div>
      <pre className="text-foreground/90 overflow-x-auto p-3.5 font-mono text-xs leading-relaxed">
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
 *
 * Syncs theme and language preferences with Glean's shared stores and localStorage.
 */
export default function ApiDocsPage() {
  const { t, i18n } = useTranslation('apiDocs')
  const location = useLocation()
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated)
  const desktopServerUrl = useServerConfigStore((state) => state.apiUrl)
  const theme = useThemeStore((state) => state.theme)
  const setTheme = useThemeStore((state) => state.setTheme)
  const setLanguage = useLanguageStore((state) => state.setLanguage)
  const initializeLanguage = useLanguageStore((state) => state.initializeLanguage)
  const { copiedKey, copy } = useCopyState()

  const activeLocale: Locale = i18n.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'

  // Keep this tab synchronized when theme or language changes in another Glean tab
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'glean-theme') {
        initializeTheme()
      } else if (event.key === 'glean-language') {
        initializeLanguage()
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [initializeLanguage])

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

  const copyLabel = t('actions.copy')
  const copiedLabel = t('actions.copied')
  const themeOptions: Array<{ value: Theme; label: string; icon: typeof Sun }> = [
    { value: 'light', label: t('header.themeLight'), icon: Sun },
    { value: 'dark', label: t('header.themeDark'), icon: Moon },
    { value: 'system', label: t('header.themeSystem'), icon: Monitor },
  ]

  return (
    <div className="bg-background text-foreground min-h-screen">
      {/* Top sticky header */}
      <header className="border-border/70 bg-background/90 sticky top-0 z-30 border-b backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              to={isAuthenticated ? '/settings?section=api-tokens' : '/login'}
              className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }), 'gap-1.5')}
            >
              <ArrowLeft />
              <span>{isAuthenticated ? t('header.backToTokens') : t('header.signIn')}</span>
            </Link>
            <span className="text-border hidden sm:inline">/</span>
            <div className="flex items-center gap-2">
              <img
                src={`${import.meta.env.BASE_URL}glean-logo.png`}
                alt=""
                className="size-5 rounded"
              />
              <span className="text-sm font-semibold tracking-tight">{t('header.title')}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Language toggle synced with Glean */}
            <Button
              variant="outline"
              size="xs"
              onClick={() => setLanguage(activeLocale === 'zh-CN' ? 'en' : 'zh-CN')}
              aria-label={t('header.switchLanguage')}
              title={t('header.switchLanguage')}
            >
              <Languages className="size-3.5" />
              <span>{activeLocale === 'zh-CN' ? 'EN' : '中文'}</span>
            </Button>

            {/* Light / Dark / System theme control synced with Glean */}
            <div
              role="group"
              aria-label={t('header.themeLabel')}
              className="border-border/70 bg-muted/40 inline-flex items-center rounded-md border p-0.5"
            >
              {themeOptions.map((option) => {
                const Icon = option.icon
                const active = theme === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setTheme(option.value)}
                    aria-label={option.label}
                    aria-pressed={active}
                    title={option.label}
                    className={cn(
                      'inline-flex size-6 cursor-pointer items-center justify-center rounded text-xs transition-colors',
                      active
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Icon className="size-3.5" />
                  </button>
                )
              })}
            </div>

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
                  <Check className="text-success" />
                  <span>{copiedLabel}</span>
                </>
              ) : (
                <>
                  <Bot />
                  <span>{t('header.copyIngestInstruction')}</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        {/* Mobile anchor navigation */}
        <nav
          aria-label={t('nav.ariaLabel')}
          className="mb-6 flex gap-1.5 overflow-x-auto pb-2 lg:hidden"
        >
          {NAV_SECTIONS.map((section) => {
            const Icon = section.icon
            return (
              <a
                key={section.id}
                href={`#${section.id}`}
                className="border-border/70 bg-card/70 text-muted-foreground hover:text-foreground hover:bg-muted inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors"
              >
                <Icon className="size-3.5" />
                <span>{t(section.labelKey)}</span>
              </a>
            )
          })}
        </nav>

        <div className="grid gap-10 lg:grid-cols-[220px_minmax(0,1fr)]">
          {/* Desktop sticky TOC */}
          <aside className="hidden lg:block">
            <nav aria-label={t('nav.ariaLabel')} className="sticky top-20 space-y-1">
              <p className="text-muted-foreground mb-2 px-2.5 text-xs font-semibold tracking-wider uppercase">
                {t('nav.onThisPage')}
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
                    <span className="truncate">{t(section.labelKey)}</span>
                  </a>
                )
              })}

              <div className="border-border/70 mt-4 space-y-1.5 border-t pt-4">
                <p className="text-muted-foreground px-2.5 text-xs font-semibold tracking-wider uppercase">
                  {t('nav.machineReadable')}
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
                  {t('overview.badge')}
                </Badge>
                <h1 className="text-foreground text-2xl font-bold tracking-tight sm:text-3xl">
                  {t('overview.title')}
                </h1>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('overview.descriptionPrefix')}{' '}
                  <strong className="text-foreground font-medium">
                    {t('overview.settingsPath')}
                  </strong>
                  {t('overview.descriptionSuffix')}
                </p>
              </div>

              {/* Base URL & llms.txt cards */}
              <div className="border-border/70 bg-card/60 divide-border/70 divide-y overflow-hidden rounded-xl border">
                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">
                      {t('overview.serverBaseUrl')}
                    </p>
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
                        <Check className="text-success" />
                        <span>{copiedLabel}</span>
                      </>
                    ) : (
                      <>
                        <Copy />
                        <span>{copyLabel}</span>
                      </>
                    )}
                  </Button>
                </div>

                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">
                      {t('overview.allLlmsLabel')}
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
                      <span>{t('actions.open')}</span>
                      <ExternalLink className="size-3" />
                    </a>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void copy('all-llms-url', allLlmsUrl)}
                    >
                      {copiedKey === 'all-llms-url' ? (
                        <>
                          <Check className="text-success" />
                          <span>{copiedLabel}</span>
                        </>
                      ) : (
                        <>
                          <Copy />
                          <span>{t('actions.copyUrl')}</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-muted-foreground text-xs font-medium">
                      {t('overview.ingestLlmsLabel')}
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
                      <span>{t('actions.open')}</span>
                      <ExternalLink className="size-3" />
                    </a>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void copy('ingest-llms-url', ingestLlmsUrl)}
                    >
                      {copiedKey === 'ingest-llms-url' ? (
                        <>
                          <Check className="text-success" />
                          <span>{copiedLabel}</span>
                        </>
                      ) : (
                        <>
                          <Copy />
                          <span>{t('actions.copyUrl')}</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Token Scopes */}
              <div className="space-y-2.5">
                <h2 className="text-foreground text-base font-semibold">
                  {t('overview.authTitle')}
                </h2>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('overview.authDescPart1')} <code className={INLINE_CODE_CLASS}>glean_</code>{' '}
                  {t('overview.authDescPart2')}{' '}
                  <code className={INLINE_CODE_CLASS}>Authorization: Bearer &lt;API_TOKEN&gt;</code>{' '}
                  {t('overview.authDescPart3')}
                </p>
                <div className="border-border/70 bg-card/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/50 border-border/70 border-b">
                      <tr>
                        <th className="px-4 py-2.5 font-semibold">{t('overview.columns.scope')}</th>
                        <th className="px-4 py-2.5 font-semibold">
                          {t('overview.columns.integrations')}
                        </th>
                        <th className="px-4 py-2.5 font-semibold">
                          {t('overview.columns.capabilities')}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/70 divide-y">
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">feeds:ingest</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.feedsIngestIntegrations')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.feedsIngestDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">feeds:manage</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.feedsManageIntegrations')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.feedsManageDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">mcp:read</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.mcpReadIntegrations')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.mcpReadDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">extension:write</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.extensionWriteIntegrations')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.extensionWriteDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2.5 font-mono font-medium">reader:sync</td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.readerSyncIntegrations')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2.5">
                          {t('overview.scopes.readerSyncDesc')}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 1. Virtual Feed Ingest API */}
            <section id="ingest" className="border-border/70 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Webhook className="text-primary size-5" />
                    <h2 className="text-foreground text-xl font-semibold tracking-tight">
                      {t('ingest.title')}
                    </h2>
                  </div>
                  <p className="text-muted-foreground text-sm">{t('ingest.description')}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => void copy('ingest-agent-instruction', ingestAgentInstruction)}
                  >
                    {copiedKey === 'ingest-agent-instruction' ? (
                      <>
                        <Check className="text-success" />
                        <span>{copiedLabel}</span>
                      </>
                    ) : (
                      <>
                        <Bot />
                        <span>{t('actions.copyInstructionForAgents')}</span>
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
                  <strong>{t('ingest.rulesLabel')}</strong> {t('ingest.rulesBody')}
                </AlertDescription>
              </Alert>

              {/* Endpoints list */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">
                  {t('ingest.endpointsTitle')}
                </h3>
                <div className="border-border/70 bg-card/60 divide-border/70 divide-y overflow-hidden rounded-xl border">
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/entries"
                    scope="feeds:ingest"
                    description={t('ingest.endpoints.single')}
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds/{feed_id}/entries"
                    scope="feeds:ingest"
                    description={t('ingest.endpoints.byId')}
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds/{feed_id}/entries/batch"
                    scope="feeds:ingest"
                    description={t('ingest.endpoints.batch')}
                  />
                  <EndpointRow
                    method="DELETE"
                    path="/api/ingest/feeds/{feed_id}/entries/{entry_id}"
                    scope="feeds:ingest"
                    description={t('ingest.endpoints.deleteEntry')}
                  />
                  <EndpointRow
                    method="POST"
                    path="/api/ingest/feeds"
                    scope="feeds:manage"
                    description={t('ingest.endpoints.createFeed')}
                  />
                  <EndpointRow
                    method="PATCH"
                    path="/api/ingest/feeds/{feed_id}"
                    scope="feeds:manage"
                    description={t('ingest.endpoints.updateFeed')}
                  />
                  <EndpointRow
                    method="DELETE"
                    path="/api/ingest/feeds/{feed_id}"
                    scope="feeds:manage"
                    description={t('ingest.endpoints.deleteFeed')}
                  />
                </div>
              </div>

              {/* Request schema table */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">
                  {t('ingest.bodyFieldsTitle')}
                </h3>
                <div className="border-border/70 bg-card/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/50 border-border/70 border-b">
                      <tr>
                        <th className="px-4 py-2.5 font-semibold">{t('ingest.columns.field')}</th>
                        <th className="px-4 py-2.5 font-semibold">{t('ingest.columns.type')}</th>
                        <th className="px-4 py-2.5 font-semibold">
                          {t('ingest.columns.constraints')}
                        </th>
                        <th className="px-4 py-2.5 font-semibold">
                          {t('ingest.columns.description')}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/70 divide-y">
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">title *</td>
                        <td className="px-4 py-2 font-mono">string</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.titleConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.titleDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">content</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.contentConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.contentDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">content_format</td>
                        <td className="px-4 py-2 font-mono">
                          &quot;html&quot; | &quot;markdown&quot; | &quot;text&quot;
                        </td>
                        <td className="text-muted-foreground px-4 py-2 font-mono">
                          &quot;html&quot;
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.contentFormatDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">summary</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.summaryConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.summaryDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">url</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.urlConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.urlDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">author</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.authorConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.authorDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">external_id</td>
                        <td className="px-4 py-2 font-mono">string | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.externalIdConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.externalIdDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">published_at</td>
                        <td className="px-4 py-2 font-mono">ISO-8601 | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.publishedAtConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.publishedAtDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">fetch_fulltext</td>
                        <td className="px-4 py-2 font-mono">boolean | null</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.fetchFulltextConstraints')}
                        </td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.fetchFulltextDesc')}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2 font-mono font-medium">upsert</td>
                        <td className="px-4 py-2 font-mono">boolean</td>
                        <td className="text-muted-foreground px-4 py-2 font-mono">false</td>
                        <td className="text-muted-foreground px-4 py-2">
                          {t('ingest.fields.upsertDesc')}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Virtual Feed config note */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">
                  {t('ingest.configTitle')} (
                  <code className={INLINE_CODE_CLASS}>ingest_config</code>)
                </h3>
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {t('ingest.configDesc')}
                </p>
              </div>

              <div className="grid gap-4">
                <CodeBlock
                  title={t('ingest.examples.singleMarkdown')}
                  code={ingestSingleCurl}
                  copyKey="ingest-single-curl"
                  copiedKey={copiedKey}
                  onCopy={copy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  copyAriaLabel={t('actions.copyAria', {
                    title: t('ingest.examples.singleMarkdown'),
                  })}
                />
                <CodeBlock
                  title={t('ingest.examples.batch')}
                  code={ingestBatchCurl}
                  copyKey="ingest-batch-curl"
                  copiedKey={copiedKey}
                  onCopy={copy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  copyAriaLabel={t('actions.copyAria', {
                    title: t('ingest.examples.batch'),
                  })}
                />
              </div>

              {/* Error codes */}
              <div className="space-y-2">
                <h3 className="text-foreground text-sm font-semibold">{t('ingest.errorsTitle')}</h3>
                <div className="border-border/70 bg-card/60 overflow-x-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-muted/50 border-border/70 border-b">
                      <tr>
                        <th className="px-4 py-2 font-semibold">
                          {t('ingest.errorColumns.status')}
                        </th>
                        <th className="px-4 py-2 font-semibold">
                          {t('ingest.errorColumns.cause')}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/70 divide-y">
                      {(['400', '401', '403', '404', '422', '429'] as const).map((code) => (
                        <tr key={code}>
                          <td className="px-4 py-2 font-mono font-medium">{code}</td>
                          <td className="text-muted-foreground px-4 py-2">
                            {t(`ingest.errors.${code}`)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 2. MCP Server */}
            <section id="mcp" className="border-border/70 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Bot className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    {t('mcp.title')}
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('mcp.descriptionPrefix')} <code className={INLINE_CODE_CLASS}>{mcpUrl}</code>{' '}
                  {t('mcp.descriptionMiddle')}{' '}
                  <code className={INLINE_CODE_CLASS}>Authorization: Bearer &lt;API_TOKEN&gt;</code>
                </p>
              </div>

              <CodeBlock
                title={t('mcp.configTitle')}
                code={mcpConfigJson}
                copyKey="mcp-config-json"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                copyAriaLabel={t('actions.copyAria', { title: t('mcp.configTitle') })}
              />

              <div className="border-border/70 bg-card/60 overflow-x-auto rounded-xl border">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/50 border-border/70 border-b">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">{t('mcp.columns.tool')}</th>
                      <th className="px-4 py-2.5 font-semibold">{t('mcp.columns.scope')}</th>
                      <th className="px-4 py-2.5 font-semibold">{t('mcp.columns.parameters')}</th>
                      <th className="px-4 py-2.5 font-semibold">{t('mcp.columns.description')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-border/70 divide-y">
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">search_entries</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        query, feed_id?, limit? (1..100)
                      </td>
                      <td className="text-muted-foreground px-4 py-2">{t('mcp.tools.search')}</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">get_entry</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">entry_id</td>
                      <td className="text-muted-foreground px-4 py-2">{t('mcp.tools.get')}</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">list_entries_by_date</td>
                      <td className="px-4 py-2 font-mono">mcp:read</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        start_date, end_date, feed_id?, is_read?, limit? (1..200)
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        {t('mcp.tools.listByDate')}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">list_subscriptions</td>
                      <td className="px-4 py-2 font-mono">mcp:read | feeds:ingest</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">folder_id?</td>
                      <td className="text-muted-foreground px-4 py-2">{t('mcp.tools.listSubs')}</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">push_to_virtual_feed</td>
                      <td className="px-4 py-2 font-mono">feeds:ingest</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        title, content?, content_format?, feed_id?, external_id?, upsert?, ...
                      </td>
                      <td className="text-muted-foreground px-4 py-2">{t('mcp.tools.push')}</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2 font-mono font-medium">create_virtual_feed</td>
                      <td className="px-4 py-2 font-mono">feeds:manage</td>
                      <td className="text-muted-foreground px-4 py-2 font-mono">
                        title, description?, folder_id?, default_author?, ...
                      </td>
                      <td className="text-muted-foreground px-4 py-2">
                        {t('mcp.tools.createFeed')}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            {/* 3. Browser Extension / Quick Capture API */}
            <section
              id="extension"
              className="border-border/70 scroll-mt-20 space-y-5 border-t pt-8"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Puzzle className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    {t('extension.title')}
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('extension.descriptionPrefix')}{' '}
                  <code className={INLINE_CODE_CLASS}>extension:write</code>{' '}
                  {t('extension.descriptionSuffix')}
                </p>
              </div>

              <div className="border-border/70 bg-card/60 divide-border/70 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="GET"
                  path="/api/extension/connection"
                  scope="extension:write"
                  description={t('extension.endpoints.connection')}
                />
                <EndpointRow
                  method="POST"
                  path="/api/extension/subscriptions"
                  scope="extension:write"
                  description={t('extension.endpoints.subscriptions')}
                />
                <EndpointRow
                  method="POST"
                  path="/api/extension/bookmarks"
                  scope="extension:write"
                  description={t('extension.endpoints.bookmarks')}
                />
              </div>

              <CodeBlock
                title={t('extension.exampleTitle')}
                code={extensionBookmarkCurl}
                copyKey="extension-bookmark-curl"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                copyAriaLabel={t('actions.copyAria', { title: t('extension.exampleTitle') })}
              />
            </section>

            {/* 4. FreshRSS / Google Reader Sync API */}
            <section
              id="freshrss"
              className="border-border/70 scroll-mt-20 space-y-5 border-t pt-8"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Rss className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    {t('freshrss.title')}
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('freshrss.descriptionPrefix')}{' '}
                  <code className={INLINE_CODE_CLASS}>{freshrssUrl}</code>{' '}
                  {t('freshrss.descriptionMiddle')}{' '}
                  <code className={INLINE_CODE_CLASS}>reader:sync</code>{' '}
                  {t('freshrss.descriptionSuffix')}
                </p>
              </div>

              <div className="border-border/70 bg-card/60 divide-border/70 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="POST"
                  path="/api/greader.php/accounts/ClientLogin"
                  scope="reader:sync"
                  description={t('freshrss.endpoints.clientLogin')}
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/token"
                  scope="reader:sync"
                  description={t('freshrss.endpoints.token')}
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/subscription/list"
                  scope="reader:sync"
                  description={t('freshrss.endpoints.subscriptions')}
                />
                <EndpointRow
                  method="GET"
                  path="/api/greader.php/reader/api/0/stream/items/ids"
                  scope="reader:sync"
                  description={t('freshrss.endpoints.itemIds')}
                />
                <EndpointRow
                  method="POST"
                  path="/api/greader.php/reader/api/0/edit-tag"
                  scope="reader:sync"
                  description={t('freshrss.endpoints.editTag')}
                />
              </div>
            </section>

            {/* 5. Fever v3 Sync API */}
            <section id="fever" className="border-border/70 scroll-mt-20 space-y-5 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Flame className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    {t('fever.title')}
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('fever.descriptionPrefix')}{' '}
                  <code className={INLINE_CODE_CLASS}>{feverUrl}</code>{' '}
                  {t('fever.descriptionAliases')}{' '}
                  <code className={INLINE_CODE_CLASS}>
                    api_key = md5(&quot;&lt;username&gt;:&lt;API_TOKEN&gt;&quot;)
                  </code>{' '}
                  {t('fever.descriptionScopePrefix')}{' '}
                  <code className={INLINE_CODE_CLASS}>reader:sync</code>{' '}
                  {t('fever.descriptionScopeSuffix')}
                </p>
              </div>

              <div className="border-border/70 bg-card/60 divide-border/70 divide-y overflow-hidden rounded-xl border">
                <EndpointRow
                  method="POST"
                  path="/api/fever/"
                  scope="reader:sync"
                  description={t('fever.endpointDesc')}
                />
              </div>
            </section>

            {/* 6. Health Check */}
            <section id="health" className="border-border/70 scroll-mt-20 space-y-4 border-t pt-8">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <HeartPulse className="text-primary size-5" />
                  <h2 className="text-foreground text-xl font-semibold tracking-tight">
                    {t('health.title')}
                  </h2>
                </div>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {t('health.descriptionPrefix')}{' '}
                  <code className={INLINE_CODE_CLASS}>{healthUrl}</code>
                </p>
              </div>

              <div className="border-border/70 bg-card/60 overflow-hidden rounded-xl border">
                <EndpointRow
                  method="GET"
                  path="/api/health"
                  description={t('health.endpointDesc')}
                />
              </div>
            </section>
          </main>
        </div>
      </div>
    </div>
  )
}
