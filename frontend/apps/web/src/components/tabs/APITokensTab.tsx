import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiTokenService } from '@glean/api-client'
import type {
  APIToken,
  APITokenScope,
  CreateAPITokenRequest,
  UpdateAPITokenRequest,
} from '@glean/types'
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  Badge,
  Button,
  buttonVariants,
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  cn,
} from '@glean/ui'
import {
  AlertCircle,
  BookOpen,
  Bot,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Flame,
  Info,
  Key,
  Loader2,
  Pencil,
  Plus,
  Puzzle,
  Rss,
  Trash2,
  Webhook,
} from 'lucide-react'
import { format, formatDistanceToNow, isPast } from 'date-fns'
import { enUS, zhCN } from 'date-fns/locale'
import { useTranslation } from '@glean/i18n'
import { useAllSubscriptions } from '../../hooks/useSubscriptions'
import { useAuthStore } from '../../stores/authStore'
import { useServerConfigStore } from '../../stores/serverConfigStore'
import {
  buildIngestAgentInstruction,
  getApiServerBaseUrl,
  getIngestLlmsUrl,
} from '../../utils/apiDocs'
import { apiErrorMessage } from '../../utils/apiError'

const ALL_SCOPES: APITokenScope[] = [
  'mcp:read',
  'reader:sync',
  'extension:write',
  'feeds:ingest',
  'feeds:manage',
]

const SCOPE_I18N_KEY: Record<APITokenScope, string> = {
  'mcp:read': 'mcpRead',
  'reader:sync': 'readerSync',
  'extension:write': 'extensionWrite',
  'feeds:ingest': 'feedsIngest',
  'feeds:manage': 'feedsManage',
}

const DEFAULT_SCOPES: APITokenScope[] = ['mcp:read', 'reader:sync', 'extension:write']

const SCOPE_PRESETS: Array<{ id: string; scopes: APITokenScope[]; restrictFeeds?: boolean }> = [
  { id: 'standard', scopes: DEFAULT_SCOPES },
  { id: 'ingest', scopes: ['feeds:ingest'], restrictFeeds: true },
  { id: 'agent', scopes: ['mcp:read', 'feeds:ingest'] },
  { id: 'reader', scopes: ['reader:sync'] },
  { id: 'extension', scopes: ['extension:write'] },
]

function useCopyFeedback() {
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

  const clear = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setCopiedKey(null)
  }, [])

  return { copiedKey, copy, clear }
}

interface ConfigFieldRowProps {
  label: string
  value: string
  hint?: string
  mono?: boolean
  copyKey?: string
  copiedKey?: string | null
  onCopy?: (key: string, value: string) => void
  copyLabel: string
  copiedLabel: string
}

function ConfigFieldRow({
  label,
  value,
  hint,
  mono = true,
  copyKey,
  copiedKey,
  onCopy,
  copyLabel,
  copiedLabel,
}: ConfigFieldRowProps) {
  const isCopied = Boolean(copyKey && copiedKey === copyKey)

  return (
    <div className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-muted-foreground text-xs font-medium">{label}</div>
        <div
          className={cn(
            'text-foreground min-w-0 text-sm break-all',
            mono ? 'font-mono text-xs sm:text-[13px]' : 'text-muted-foreground'
          )}
        >
          {value}
        </div>
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
      </div>
      {copyKey && onCopy && value && (
        <Button
          variant="outline"
          size="xs"
          onClick={() => void onCopy(copyKey, value)}
          aria-label={`${copyLabel} ${label}`}
          className="shrink-0 self-start sm:self-center"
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
      )}
    </div>
  )
}

interface SetupStepsListProps {
  title: string
  steps: string[]
}

function SetupStepsList({ title, steps }: SetupStepsListProps) {
  return (
    <div className="space-y-2">
      <p className="text-foreground text-xs font-medium">{title}</p>
      <ol className="text-muted-foreground space-y-1.5 text-sm">
        {steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2.5">
            <span className="bg-primary/10 text-primary mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
              {index + 1}
            </span>
            <span className="leading-relaxed">{step}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

interface ScopeSelectorProps {
  selectedScopes: APITokenScope[]
  onToggleScope: (scope: APITokenScope) => void
  onApplyPreset: (scopes: APITokenScope[], restrictFeeds?: boolean) => void
  restrictFeeds: boolean
  onRestrictFeedsChange: (restricted: boolean) => void
  selectedFeedIds: string[]
  onToggleFeedId: (feedId: string) => void
  virtualFeeds: Array<{ id: string; title: string }>
  disabled?: boolean
}

function ScopeSelector({
  selectedScopes,
  onToggleScope,
  onApplyPreset,
  restrictFeeds,
  onRestrictFeedsChange,
  selectedFeedIds,
  onToggleFeedId,
  virtualFeeds,
  disabled,
}: ScopeSelectorProps) {
  const { t } = useTranslation('settings')
  const hasIngest = selectedScopes.includes('feeds:ingest')

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label className="text-xs">{t('apiTokens.presetsLabel')}</Label>
        <div className="flex flex-wrap gap-1.5">
          {SCOPE_PRESETS.map((preset) => (
            <Button
              key={preset.id}
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled}
              onClick={() => onApplyPreset(preset.scopes, preset.restrictFeeds)}
            >
              {t(`apiTokens.presets.${preset.id}`)}
            </Button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <Label>{t('apiTokens.scopesLabel')}</Label>
        <p className="text-muted-foreground text-xs">{t('apiTokens.scopesHint')}</p>
        <div className="border-border/60 divide-border/60 divide-y rounded-lg border">
          {ALL_SCOPES.map((scope) => {
            const checked = selectedScopes.includes(scope)
            return (
              <label
                key={scope}
                className="hover:bg-muted/30 flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm"
              >
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onToggleScope(scope)}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span>{t(`apiTokens.scopes.${SCOPE_I18N_KEY[scope]}`)}</span>
                    <code className="text-muted-foreground text-[11px] font-normal">{scope}</code>
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {t(`apiTokens.scopes.${SCOPE_I18N_KEY[scope]}Desc`)}
                  </span>
                </span>
              </label>
            )
          })}
        </div>
      </div>

      {hasIngest && (
        <div className="border-border/60 bg-muted/20 space-y-2 rounded-lg border p-3">
          <Label className="text-xs">{t('apiTokens.scopedFeedsLabel')}</Label>
          <div className="flex flex-wrap gap-3 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                checked={!restrictFeeds}
                disabled={disabled}
                onChange={() => onRestrictFeedsChange(false)}
              />
              <span>{t('apiTokens.scopedFeedsAll')}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                checked={restrictFeeds}
                disabled={disabled}
                onChange={() => onRestrictFeedsChange(true)}
              />
              <span>{t('apiTokens.scopedFeedsSelected')}</span>
            </label>
          </div>
          {restrictFeeds && (
            <div className="space-y-1.5 pt-1">
              {virtualFeeds.length === 0 ? (
                <p className="text-muted-foreground text-xs">{t('apiTokens.scopedFeedsEmpty')}</p>
              ) : (
                <div className="max-h-32 space-y-1 overflow-y-auto pr-1">
                  {virtualFeeds.map((feed) => (
                    <label key={feed.id} className="flex cursor-pointer items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={selectedFeedIds.includes(feed.id)}
                        disabled={disabled}
                        onChange={() => onToggleFeedId(feed.id)}
                      />
                      <span className="truncate">{feed.title}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ApiDocsNavLink({
  to,
  className,
  children,
}: {
  to: string
  className?: string
  children: ReactNode
}) {
  const inRouter = useInRouterContext()
  const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

  if (inRouter && isTauri) {
    return (
      <Link to={to} className={className}>
        {children}
      </Link>
    )
  }

  return (
    <a href={to} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
    </a>
  )
}

/**
 * API Tokens tab component for Settings.
 *
 * Manages scoped API tokens and provides connection guides for MCP, Ingest API,
 * FreshRSS, Fever, and the Glean browser extension.
 */
export function APITokensTab() {
  const { t, i18n } = useTranslation('settings')
  const dateLocale = i18n.language.toLowerCase().startsWith('zh') ? zhCN : enUS
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.user)
  const { copiedKey, copy, clear: clearCopy } = useCopyFeedback()
  const { data: allSubscriptions = [] } = useAllSubscriptions()

  const virtualFeeds = useMemo(
    () =>
      allSubscriptions
        .filter((sub) => sub.feed.source_type === 'virtual')
        .map((sub) => ({
          id: sub.feed_id,
          title: sub.custom_title || sub.feed.title || sub.feed_id,
        })),
    [allSubscriptions]
  )
  const virtualFeedTitleById = useMemo(
    () => new Map(virtualFeeds.map((item) => [item.id, item.title])),
    [virtualFeeds]
  )

  const desktopServerUrl = useServerConfigStore((state) => state.apiUrl)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [showRevokeDialog, setShowRevokeDialog] = useState(false)
  const [showAgentPreviewDialog, setShowAgentPreviewDialog] = useState(false)
  const [tokenToRevoke, setTokenToRevoke] = useState<APIToken | null>(null)
  const [editingToken, setEditingToken] = useState<APIToken | null>(null)

  // Create form state
  const [newTokenName, setNewTokenName] = useState('')
  const [expiresInDays, setExpiresInDays] = useState<string>('never')
  const [newScopes, setNewScopes] = useState<APITokenScope[]>(DEFAULT_SCOPES)
  const [newRestrictFeeds, setNewRestrictFeeds] = useState(false)
  const [newScopedFeedIds, setNewScopedFeedIds] = useState<string[]>([])
  const [createdToken, setCreatedToken] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)

  // Edit form state
  const [editName, setEditName] = useState('')
  const [editScopes, setEditScopes] = useState<APITokenScope[]>(DEFAULT_SCOPES)
  const [editRestrictFeeds, setEditRestrictFeeds] = useState(false)
  const [editScopedFeedIds, setEditScopedFeedIds] = useState<string[]>([])
  const [editError, setEditError] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState<string | null>(null)

  const expirationOptions = useMemo(
    () => [
      { value: 'never', label: t('apiTokens.expiration.never') },
      { value: '30', label: t('apiTokens.expiration.30days') },
      { value: '90', label: t('apiTokens.expiration.90days') },
      { value: '365', label: t('apiTokens.expiration.1year') },
    ],
    [t]
  )

  const serverBaseUrl = getApiServerBaseUrl(desktopServerUrl)

  const mcpUrl = `${serverBaseUrl}/mcp/mcp`
  const ingestSingleUrl = `${serverBaseUrl}/api/ingest/entries`
  const ingestByIdUrl = `${serverBaseUrl}/api/ingest/feeds/{feed_id}/entries`
  const ingestLlmsUrl = getIngestLlmsUrl(serverBaseUrl)
  const freshrssUrl = `${serverBaseUrl}/api/greader.php`
  const feverUrl = `${serverBaseUrl}/api/fever/`
  const readerUsername = user?.email || user?.id || ''
  const isAccountIdLogin = !user?.email && Boolean(user?.id)

  const ingestAgentInstruction = useMemo(
    () => buildIngestAgentInstruction(serverBaseUrl),
    [serverBaseUrl]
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

  const ingestCurlExample = useMemo(
    () =>
      `curl -X POST "${ingestSingleUrl}" \\\n  -H "Authorization: Bearer YOUR_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(
        {
          title: 'Daily Research Digest',
          content: '<p>Summary of today&#39;s findings.</p>',
          content_format: 'html',
          external_id: 'digest-2026-12-02',
        },
        null,
        2
      )}'`,
    [ingestSingleUrl]
  )

  const mcpTools = useMemo(
    () => [
      { name: 'search_entries', description: t('apiTokens.guides.mcp.toolSearch') },
      { name: 'get_entry', description: t('apiTokens.guides.mcp.toolGet') },
      { name: 'list_entries_by_date', description: t('apiTokens.guides.mcp.toolList') },
      { name: 'list_subscriptions', description: t('apiTokens.guides.mcp.toolSubs') },
      { name: 'push_to_virtual_feed', description: t('apiTokens.guides.mcp.toolPush') },
      { name: 'create_virtual_feed', description: t('apiTokens.guides.mcp.toolCreateVirtual') },
    ],
    [t]
  )

  const {
    data: tokensData,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['apiTokens'],
    queryFn: () => apiTokenService.getTokens(),
  })

  const createMutation = useMutation({
    mutationFn: (data: CreateAPITokenRequest) => apiTokenService.createToken(data),
    onSuccess: (response) => {
      setCreateError(null)
      setCreatedToken(response.token)
      void queryClient.invalidateQueries({ queryKey: ['apiTokens'] })
    },
    onError: (err) => {
      setCreateError(apiErrorMessage(err))
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ tokenId, data }: { tokenId: string; data: UpdateAPITokenRequest }) =>
      apiTokenService.updateToken(tokenId, data),
    onSuccess: () => {
      setEditError(null)
      setEditingToken(null)
      void queryClient.invalidateQueries({ queryKey: ['apiTokens'] })
    },
    onError: (err) => {
      setEditError(apiErrorMessage(err))
    },
  })

  const revokeMutation = useMutation({
    mutationFn: (tokenId: string) => apiTokenService.revokeToken(tokenId),
    onSuccess: () => {
      setRevokeError(null)
      void queryClient.invalidateQueries({ queryKey: ['apiTokens'] })
      setShowRevokeDialog(false)
      setTokenToRevoke(null)
    },
    onError: (err) => {
      setRevokeError(apiErrorMessage(err))
    },
  })

  const toggleInList = <T,>(items: T[], value: T): T[] =>
    items.includes(value) ? items.filter((item) => item !== value) : [...items, value]

  const openCreateDialog = () => {
    setCreateError(null)
    setCreatedToken(null)
    setNewScopes(DEFAULT_SCOPES)
    setNewRestrictFeeds(false)
    setNewScopedFeedIds([])
    setShowCreateDialog(true)
  }

  const handleCloseCreateDialog = () => {
    setShowCreateDialog(false)
    setNewTokenName('')
    setExpiresInDays('never')
    setNewScopes(DEFAULT_SCOPES)
    setNewRestrictFeeds(false)
    setNewScopedFeedIds([])
    setCreatedToken(null)
    setCreateError(null)
    clearCopy()
  }

  const openEditDialog = (token: APIToken) => {
    setEditError(null)
    setEditingToken(token)
    setEditName(token.name)
    setEditScopes(token.scopes?.length ? token.scopes : DEFAULT_SCOPES)
    setEditRestrictFeeds(token.scoped_feed_ids !== null)
    setEditScopedFeedIds(token.scoped_feed_ids ?? [])
  }

  const handleCreate = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!newTokenName.trim() || newScopes.length === 0 || createMutation.isPending) return

    setCreateError(null)
    const expiresValue = expiresInDays === 'never' ? null : parseInt(expiresInDays, 10)
    const hasIngest = newScopes.includes('feeds:ingest')
    try {
      await createMutation.mutateAsync({
        name: newTokenName.trim(),
        expires_in_days: expiresValue,
        scopes: newScopes,
        scoped_feed_ids: hasIngest && newRestrictFeeds ? newScopedFeedIds : null,
      })
    } catch {
      // Handled via mutation onError
    }
  }

  const handleSaveEdit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!editingToken || !editName.trim() || editScopes.length === 0 || updateMutation.isPending) {
      return
    }
    setEditError(null)
    const hasIngest = editScopes.includes('feeds:ingest')
    try {
      await updateMutation.mutateAsync({
        tokenId: editingToken.id,
        data: {
          name: editName.trim(),
          scopes: editScopes,
          scoped_feed_ids: hasIngest && editRestrictFeeds ? editScopedFeedIds : null,
        },
      })
    } catch {
      // Handled via mutation onError
    }
  }

  const handleRevoke = (token: APIToken) => {
    setRevokeError(null)
    setTokenToRevoke(token)
    setShowRevokeDialog(true)
  }

  const confirmRevoke = async () => {
    if (!tokenToRevoke || revokeMutation.isPending) return
    try {
      await revokeMutation.mutateAsync(tokenToRevoke.id)
    } catch {
      // Handled via mutation onError
    }
  }

  const tokens = tokensData?.tokens ?? []
  const copyLabel = t('apiTokens.copy')
  const copiedLabel = t('apiTokens.copied')

  const formatFeedScopeBadge = (token: APIToken): string | null => {
    if (!token.scopes?.includes('feeds:ingest')) return null
    if (token.scoped_feed_ids === null) return t('apiTokens.scopedFeedsSummaryAll')
    if (token.scoped_feed_ids.length === 0) return t('apiTokens.scopedFeedsSummaryNone')
    if (token.scoped_feed_ids.length === 1) {
      return (
        virtualFeedTitleById.get(token.scoped_feed_ids[0]) ??
        t('apiTokens.scopedFeedsSummaryCount', { count: 1 })
      )
    }
    return t('apiTokens.scopedFeedsSummaryCount', { count: token.scoped_feed_ids.length })
  }

  return (
    <div className="space-y-6 pb-4">
      {/* Token List Section */}
      <section className="space-y-3" aria-labelledby="api-tokens-list-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <h3 id="api-tokens-list-heading" className="text-foreground text-base font-semibold">
                {t('apiTokens.listTitle')}
              </h3>
              {!isLoading && !error && (
                <Badge variant="secondary" size="default">
                  {tokens.length}
                </Badge>
              )}
            </div>
            <p className="text-muted-foreground text-sm">{t('apiTokens.description')}</p>
          </div>
          <Button size="sm" onClick={openCreateDialog} className="btn-glow shrink-0">
            <Plus data-icon="inline-start" />
            {t('apiTokens.createToken')}
          </Button>
        </div>

        {/* Error State */}
        {error && (
          <Alert variant="error">
            <AlertCircle />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{t('apiTokens.loadError')}</span>
              <Button variant="outline" size="xs" onClick={() => void refetch()}>
                {t('apiTokens.retry')}
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {/* Loading State */}
        {isLoading && (
          <div className="border-border/60 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
            {[1, 2, 3].map((item) => (
              <div key={item} className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Skeleton className="size-8 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className="h-4 w-36" />
                    <Skeleton className="h-3 w-28" />
                  </div>
                </div>
                <Skeleton className="h-7 w-7 rounded-md" />
              </div>
            ))}
          </div>
        )}

        {/* Token List */}
        {!isLoading && !error && (
          <div className="border-border/60 bg-card/40 overflow-hidden rounded-xl border">
            {tokens.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
                <div className="bg-muted/60 text-muted-foreground mb-3 flex size-10 items-center justify-center rounded-xl">
                  <Key className="size-5" />
                </div>
                <p className="text-foreground text-sm font-medium">{t('apiTokens.noTokens')}</p>
                <p className="text-muted-foreground mt-1 max-w-sm text-xs">
                  {t('apiTokens.noTokensDesc')}
                </p>
                <Button variant="outline" size="sm" onClick={openCreateDialog} className="mt-4">
                  <Plus data-icon="inline-start" />
                  {t('apiTokens.createToken')}
                </Button>
              </div>
            ) : (
              <>
                <div
                  aria-hidden="true"
                  className="border-border/60 bg-muted/30 text-muted-foreground hidden border-b px-4 py-2 text-xs font-medium md:grid md:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center md:gap-4"
                >
                  <span>{t('apiTokens.columns.token')}</span>
                  <span>{t('apiTokens.columns.lastUsed')}</span>
                  <span>{t('apiTokens.columns.expiration')}</span>
                  <span className="w-16 text-right">
                    <span className="sr-only">{t('apiTokens.columns.actions')}</span>
                  </span>
                </div>
                <ul className="divide-border/60 divide-y">
                  {tokens.map((token) => {
                    const isExpired = Boolean(
                      token.expires_at && isPast(new Date(token.expires_at))
                    )
                    const lastUsedDate = token.last_used_at ? new Date(token.last_used_at) : null
                    const lastUsedText = lastUsedDate
                      ? formatDistanceToNow(lastUsedDate, {
                          addSuffix: true,
                          locale: dateLocale,
                        })
                      : null
                    const expiresDate = token.expires_at ? new Date(token.expires_at) : null
                    const expiresDateText = expiresDate
                      ? format(expiresDate, 'PPP', { locale: dateLocale })
                      : null
                    const feedScopeLabel = formatFeedScopeBadge(token)

                    return (
                      <li
                        key={token.id}
                        className="hover:bg-muted/30 flex flex-col gap-2 px-4 py-3 transition-colors md:grid md:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center md:gap-4"
                      >
                        <div className="flex min-w-0 items-start justify-between gap-3">
                          <div className="flex min-w-0 items-start gap-3">
                            <div className="bg-primary/10 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                              <Key className="size-4" />
                            </div>
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className="text-foreground truncate text-sm font-medium"
                                  title={token.name}
                                >
                                  {token.name}
                                </span>
                                {isExpired && (
                                  <Badge variant="error" size="sm">
                                    {t('apiTokens.expired')}
                                  </Badge>
                                )}
                              </div>
                              <span className="text-muted-foreground block font-mono text-xs">
                                {token.token_prefix}...
                              </span>
                              <div className="flex flex-wrap gap-1 pt-0.5">
                                {(token.scopes ?? []).map((scope) => (
                                  <Badge key={scope} variant="secondary" size="sm">
                                    {t(`apiTokens.scopes.${SCOPE_I18N_KEY[scope] ?? scope}`)}
                                  </Badge>
                                ))}
                                {feedScopeLabel && (
                                  <Badge variant="outline" size="sm">
                                    {feedScopeLabel}
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1 md:hidden">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => openEditDialog(token)}
                              aria-label={t('apiTokens.editAriaLabel', { name: token.name })}
                            >
                              <Pencil />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => handleRevoke(token)}
                              aria-label={t('apiTokens.revokeAriaLabel', { name: token.name })}
                              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 />
                            </Button>
                          </div>
                        </div>

                        <div className="text-muted-foreground hidden items-center gap-1.5 text-xs md:flex">
                          {lastUsedText && lastUsedDate && token.last_used_at ? (
                            <>
                              <Clock className="size-3.5 shrink-0" />
                              <time
                                dateTime={token.last_used_at}
                                title={lastUsedDate.toLocaleString(i18n.language)}
                                className="truncate"
                              >
                                {lastUsedText}
                              </time>
                            </>
                          ) : (
                            <span className="text-muted-foreground/70">
                              {t('apiTokens.neverUsed')}
                            </span>
                          )}
                        </div>

                        <div
                          className={cn(
                            'hidden text-xs md:block',
                            isExpired ? 'text-destructive font-medium' : 'text-muted-foreground'
                          )}
                        >
                          {expiresDateText ?? t('apiTokens.neverExpires')}
                        </div>

                        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 pl-11 text-xs md:hidden">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3 shrink-0" />
                            {lastUsedText
                              ? t('apiTokens.lastUsed', { time: lastUsedText })
                              : t('apiTokens.neverUsed')}
                          </span>
                          <span className={cn(isExpired && 'text-destructive font-medium')}>
                            {expiresDateText
                              ? t('apiTokens.expiresAt', { date: expiresDateText })
                              : t('apiTokens.neverExpires')}
                          </span>
                        </div>

                        <div className="hidden shrink-0 items-center justify-end gap-1 md:flex">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => openEditDialog(token)}
                            aria-label={t('apiTokens.editAriaLabel', { name: token.name })}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => handleRevoke(token)}
                            aria-label={t('apiTokens.revokeAriaLabel', { name: token.name })}
                            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
          </div>
        )}
      </section>

      {/* Usage Guides Section */}
      <section
        className="border-border/60 bg-card/40 space-y-4 rounded-xl border p-4 sm:p-5"
        aria-labelledby="api-tokens-guides-heading"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 id="api-tokens-guides-heading" className="text-foreground text-base font-semibold">
              {t('apiTokens.guides.title')}
            </h3>
            <p className="text-muted-foreground text-sm">{t('apiTokens.guides.description')}</p>
          </div>
          <ApiDocsNavLink
            to="/api-docs"
            className={cn(buttonVariants({ variant: 'outline', size: 'xs' }), 'shrink-0')}
          >
            <BookOpen />
            <span>{t('apiTokens.guides.apiDocs')}</span>
            <ExternalLink className="size-3 opacity-70" />
          </ApiDocsNavLink>
        </div>

        <Tabs defaultValue="mcp" className="gap-4">
          <TabsList className="w-full justify-start overflow-x-auto sm:w-fit sm:justify-center">
            <TabsTab value="mcp">
              <Bot />
              {t('apiTokens.guides.tabs.mcp')}
            </TabsTab>
            <TabsTab value="ingest">
              <Webhook />
              {t('apiTokens.guides.tabs.ingest')}
            </TabsTab>
            <TabsTab value="freshrss">
              <Rss />
              {t('apiTokens.guides.tabs.freshrss')}
            </TabsTab>
            <TabsTab value="fever">
              <Flame />
              {t('apiTokens.guides.tabs.fever')}
            </TabsTab>
            <TabsTab value="extension">
              <Puzzle />
              {t('apiTokens.guides.tabs.extension')}
            </TabsTab>
          </TabsList>

          {/* MCP Guide */}
          <TabsPanel value="mcp" className="space-y-4">
            <div className="space-y-1">
              <h4 className="text-foreground text-sm font-semibold">
                {t('apiTokens.guides.mcp.title')}
              </h4>
              <p className="text-muted-foreground text-sm">
                {t('apiTokens.guides.mcp.description')}
              </p>
            </div>

            <div className="border-border/60 bg-background/60 divide-border/60 divide-y overflow-hidden rounded-lg border">
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.serverUrl')}
                value={mcpUrl}
                copyKey="mcp-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            </div>

            <div className="border-border/60 bg-muted/40 overflow-hidden rounded-lg border">
              <div className="border-border/60 flex items-center justify-between gap-2 border-b px-3.5 py-2">
                <span className="text-foreground text-xs font-medium">
                  {t('apiTokens.guides.mcp.configTitle')}
                </span>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void copy('mcp-config', mcpConfigJson)}
                  aria-label={`${copyLabel} ${t('apiTokens.guides.mcp.configTitle')}`}
                >
                  {copiedKey === 'mcp-config' ? (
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
              <pre className="text-muted-foreground overflow-x-auto p-3.5 font-mono text-xs leading-relaxed">
                {mcpConfigJson}
              </pre>
            </div>

            <div className="space-y-2">
              <p className="text-foreground text-xs font-medium">
                {t('apiTokens.guides.mcp.tools')}
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                {mcpTools.map((tool) => (
                  <div
                    key={tool.name}
                    className="border-border/60 bg-background/60 rounded-lg border px-3 py-2"
                  >
                    <code className="text-foreground text-xs font-semibold">{tool.name}</code>
                    <p className="text-muted-foreground mt-0.5 text-xs">{tool.description}</p>
                  </div>
                ))}
              </div>
            </div>

            <Alert variant="info">
              <Info />
              <AlertDescription className="text-xs">
                {t('apiTokens.guides.mcp.urlNote')}
              </AlertDescription>
            </Alert>
          </TabsPanel>

          {/* Virtual Feed Ingest API Guide */}
          <TabsPanel value="ingest" className="space-y-4">
            <div className="space-y-1">
              <h4 className="text-foreground text-sm font-semibold">
                {t('apiTokens.guides.ingest.title')}
              </h4>
              <p className="text-muted-foreground text-sm">
                {t('apiTokens.guides.ingest.description')}
              </p>
            </div>

            <div className="border-border/60 bg-background/60 flex flex-col gap-3 rounded-lg border px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <Bot className="text-primary size-4 shrink-0" />
                  <span className="text-foreground text-xs font-semibold">
                    {t('apiTokens.guides.ingest.agentTitle')}
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  {t('apiTokens.guides.ingest.agentDescription')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  onClick={() => void copy('ingest-agent-instruction', ingestAgentInstruction)}
                >
                  {copiedKey === 'ingest-agent-instruction' ? (
                    <>
                      <Check />
                      <span>{copiedLabel}</span>
                    </>
                  ) : (
                    <>
                      <Copy />
                      <span>{t('apiTokens.guides.ingest.copyAgentInstruction')}</span>
                    </>
                  )}
                </Button>
                <Button variant="outline" size="xs" onClick={() => setShowAgentPreviewDialog(true)}>
                  <Eye />
                  <span>{t('apiTokens.guides.ingest.previewAgentInstruction')}</span>
                </Button>
                <ApiDocsNavLink
                  to="/api-docs#ingest"
                  className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }))}
                >
                  <BookOpen />
                  <span>{t('apiTokens.guides.apiDocs')}</span>
                  <ExternalLink className="size-3 opacity-70" />
                </ApiDocsNavLink>
              </div>
            </div>

            <div className="border-border/60 bg-background/60 divide-border/60 divide-y overflow-hidden rounded-lg border">
              <ConfigFieldRow
                label={t('apiTokens.guides.ingest.endpointSingle')}
                value={ingestSingleUrl}
                copyKey="ingest-single-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              <ConfigFieldRow
                label={t('apiTokens.guides.ingest.endpointById')}
                value={ingestByIdUrl}
                copyKey="ingest-by-id-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            </div>

            <div className="border-border/60 bg-muted/40 overflow-hidden rounded-lg border">
              <div className="border-border/60 flex items-center justify-between gap-2 border-b px-3.5 py-2">
                <span className="text-foreground text-xs font-medium">
                  {t('apiTokens.guides.ingest.curlTitle')}
                </span>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void copy('ingest-curl', ingestCurlExample)}
                  aria-label={`${copyLabel} ${t('apiTokens.guides.ingest.curlTitle')}`}
                >
                  {copiedKey === 'ingest-curl' ? (
                    <>
                      <Check className="text-green-600 dark:text-green-500" />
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
              <pre className="text-muted-foreground overflow-x-auto p-3.5 font-mono text-xs leading-relaxed">
                {ingestCurlExample}
              </pre>
            </div>

            <Alert variant="info">
              <Info />
              <AlertDescription className="text-xs">
                {t('apiTokens.guides.ingest.note')}
              </AlertDescription>
            </Alert>
          </TabsPanel>

          {/* FreshRSS / Google Reader Guide */}
          <TabsPanel value="freshrss" className="space-y-4">
            <div className="space-y-1">
              <h4 className="text-foreground text-sm font-semibold">
                {t('apiTokens.guides.freshrss.title')}
              </h4>
              <p className="text-muted-foreground text-sm">
                {t('apiTokens.guides.freshrss.description')}
              </p>
              <p className="text-muted-foreground/80 text-xs">
                {t('apiTokens.guides.freshrss.clients')}
              </p>
            </div>

            <div className="border-border/60 bg-background/60 divide-border/60 divide-y overflow-hidden rounded-lg border">
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.serviceType')}
                value={t('apiTokens.guides.freshrss.serviceTypeValue')}
                mono={false}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.serverUrl')}
                value={freshrssUrl}
                copyKey="freshrss-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              {readerUsername && (
                <ConfigFieldRow
                  label={t('apiTokens.guides.fields.username')}
                  value={readerUsername}
                  hint={
                    isAccountIdLogin
                      ? t('apiTokens.guides.fields.usernameAccountIdHint')
                      : undefined
                  }
                  copyKey="freshrss-username"
                  copiedKey={copiedKey}
                  onCopy={copy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                />
              )}
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.password')}
                value={t('apiTokens.guides.fields.passwordTokenHint')}
                mono={false}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            </div>

            <SetupStepsList
              title={t('apiTokens.guides.freshrss.stepsTitle')}
              steps={[
                t('apiTokens.guides.freshrss.step1'),
                t('apiTokens.guides.freshrss.step2'),
                t('apiTokens.guides.freshrss.step3'),
              ]}
            />

            <Alert variant="info">
              <Info />
              <AlertDescription className="text-xs">
                {t('apiTokens.guides.freshrss.note')}
              </AlertDescription>
            </Alert>
          </TabsPanel>

          {/* Fever Guide */}
          <TabsPanel value="fever" className="space-y-4">
            <div className="space-y-1">
              <h4 className="text-foreground text-sm font-semibold">
                {t('apiTokens.guides.fever.title')}
              </h4>
              <p className="text-muted-foreground text-sm">
                {t('apiTokens.guides.fever.description')}
              </p>
              <p className="text-muted-foreground/80 text-xs">
                {t('apiTokens.guides.fever.clients')}
              </p>
            </div>

            <div className="border-border/60 bg-background/60 divide-border/60 divide-y overflow-hidden rounded-lg border">
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.serverUrl')}
                value={feverUrl}
                copyKey="fever-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              {readerUsername && (
                <ConfigFieldRow
                  label={t('apiTokens.guides.fields.username')}
                  value={readerUsername}
                  hint={
                    isAccountIdLogin
                      ? t('apiTokens.guides.fields.usernameAccountIdHint')
                      : undefined
                  }
                  copyKey="fever-username"
                  copiedKey={copiedKey}
                  onCopy={copy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                />
              )}
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.password')}
                value={t('apiTokens.guides.fields.passwordTokenHint')}
                mono={false}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            </div>

            <SetupStepsList
              title={t('apiTokens.guides.fever.stepsTitle')}
              steps={[
                t('apiTokens.guides.fever.step1'),
                t('apiTokens.guides.fever.step2'),
                t('apiTokens.guides.fever.step3'),
              ]}
            />

            <Alert variant="info">
              <Info />
              <AlertDescription className="text-xs">
                {t('apiTokens.guides.fever.note')}
              </AlertDescription>
            </Alert>
          </TabsPanel>

          {/* Browser Extension Guide */}
          <TabsPanel value="extension" className="space-y-4">
            <div className="space-y-1">
              <h4 className="text-foreground text-sm font-semibold">
                {t('apiTokens.guides.extension.title')}
              </h4>
              <p className="text-muted-foreground text-sm">
                {t('apiTokens.guides.extension.description')}
              </p>
            </div>

            <div className="border-border/60 bg-background/60 divide-border/60 divide-y overflow-hidden rounded-lg border">
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.serverUrl')}
                value={serverBaseUrl}
                copyKey="extension-url"
                copiedKey={copiedKey}
                onCopy={copy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              <ConfigFieldRow
                label={t('apiTokens.guides.fields.apiKey')}
                value={t('apiTokens.guides.fields.passwordTokenHint')}
                mono={false}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            </div>

            <SetupStepsList
              title={t('apiTokens.guides.extension.stepsTitle')}
              steps={[
                t('apiTokens.guides.extension.step1'),
                t('apiTokens.guides.extension.step2'),
                t('apiTokens.guides.extension.step3'),
              ]}
            />

            <Alert variant="info">
              <Info />
              <AlertDescription className="text-xs">
                {t('apiTokens.guides.extension.note')}
              </AlertDescription>
            </Alert>
          </TabsPanel>
        </Tabs>
      </section>

      {/* Create Token Dialog */}
      <AlertDialog
        open={showCreateDialog}
        onOpenChange={(open) => {
          if (!open) handleCloseCreateDialog()
          else setShowCreateDialog(true)
        }}
      >
        <AlertDialogPopup className="sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {createdToken ? t('apiTokens.tokenCreated') : t('apiTokens.createToken')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {createdToken ? t('apiTokens.copyWarning') : t('apiTokens.createDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {createdToken ? (
            <div className="space-y-3 px-6 py-4">
              <div className="bg-muted/50 border-border/60 flex items-center gap-2 rounded-lg border p-3">
                <code className="flex-1 font-mono text-xs break-all sm:text-sm">
                  {createdToken}
                </code>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void copy('created-token', createdToken)}
                  aria-label={copyLabel}
                  className="shrink-0"
                >
                  {copiedKey === 'created-token' ? (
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
            </div>
          ) : (
            <form id="create-api-token-form" onSubmit={(e) => void handleCreate(e)}>
              <div className="max-h-[65vh] space-y-4 overflow-y-auto px-6 py-4">
                {createError && (
                  <Alert variant="error">
                    <AlertCircle />
                    <AlertDescription>{createError}</AlertDescription>
                  </Alert>
                )}
                <div className="space-y-2">
                  <Label htmlFor="token-name">{t('apiTokens.tokenName')}</Label>
                  <Input
                    id="token-name"
                    value={newTokenName}
                    onChange={(e) => setNewTokenName(e.target.value)}
                    placeholder={t('apiTokens.tokenNamePlaceholder')}
                    autoFocus
                  />
                </div>
                <div className="space-y-2">
                  <Label>{t('apiTokens.expiresIn')}</Label>
                  <Select
                    items={expirationOptions}
                    value={expiresInDays}
                    onValueChange={(value) => setExpiresInDays(value ?? 'never')}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {expirationOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <ScopeSelector
                  selectedScopes={newScopes}
                  onToggleScope={(scope) => setNewScopes((prev) => toggleInList(prev, scope))}
                  onApplyPreset={(scopes, restrict) => {
                    setNewScopes(scopes)
                    setNewRestrictFeeds(Boolean(restrict))
                  }}
                  restrictFeeds={newRestrictFeeds}
                  onRestrictFeedsChange={setNewRestrictFeeds}
                  selectedFeedIds={newScopedFeedIds}
                  onToggleFeedId={(fid) => setNewScopedFeedIds((prev) => toggleInList(prev, fid))}
                  virtualFeeds={virtualFeeds}
                  disabled={createMutation.isPending}
                />
              </div>
            </form>
          )}

          <AlertDialogFooter>
            {createdToken ? (
              <AlertDialogClose className={buttonVariants()} onClick={handleCloseCreateDialog}>
                {t('common:actions.done')}
              </AlertDialogClose>
            ) : (
              <>
                <AlertDialogClose
                  className={buttonVariants({ variant: 'ghost' })}
                  onClick={handleCloseCreateDialog}
                >
                  {t('common:actions.cancel')}
                </AlertDialogClose>
                <Button
                  type="submit"
                  form="create-api-token-form"
                  disabled={
                    !newTokenName.trim() || newScopes.length === 0 || createMutation.isPending
                  }
                >
                  {createMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t('apiTokens.create')}
                </Button>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* Edit Token Permissions Dialog */}
      <AlertDialog
        open={Boolean(editingToken)}
        onOpenChange={(open) => {
          if (!open) {
            setEditingToken(null)
            setEditError(null)
          }
        }}
      >
        <AlertDialogPopup className="sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('apiTokens.editToken')}</AlertDialogTitle>
            <AlertDialogDescription>{t('apiTokens.editDescription')}</AlertDialogDescription>
          </AlertDialogHeader>

          <form id="edit-api-token-form" onSubmit={(e) => void handleSaveEdit(e)}>
            <div className="max-h-[65vh] space-y-4 overflow-y-auto px-6 py-4">
              {editError && (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertDescription>{editError}</AlertDescription>
                </Alert>
              )}
              <div className="space-y-2">
                <Label htmlFor="edit-token-name">{t('apiTokens.tokenName')}</Label>
                <Input
                  id="edit-token-name"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  disabled={updateMutation.isPending}
                />
              </div>
              <ScopeSelector
                selectedScopes={editScopes}
                onToggleScope={(scope) => setEditScopes((prev) => toggleInList(prev, scope))}
                onApplyPreset={(scopes, restrict) => {
                  setEditScopes(scopes)
                  setEditRestrictFeeds(Boolean(restrict))
                }}
                restrictFeeds={editRestrictFeeds}
                onRestrictFeedsChange={setEditRestrictFeeds}
                selectedFeedIds={editScopedFeedIds}
                onToggleFeedId={(fid) => setEditScopedFeedIds((prev) => toggleInList(prev, fid))}
                virtualFeeds={virtualFeeds}
                disabled={updateMutation.isPending}
              />
            </div>
          </form>

          <AlertDialogFooter>
            <AlertDialogClose className={buttonVariants({ variant: 'ghost' })}>
              {t('common:actions.cancel')}
            </AlertDialogClose>
            <Button
              type="submit"
              form="edit-api-token-form"
              disabled={!editName.trim() || editScopes.length === 0 || updateMutation.isPending}
            >
              {updateMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('apiTokens.saveChanges')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* Agent Instruction Preview Dialog */}
      <Dialog open={showAgentPreviewDialog} onOpenChange={setShowAgentPreviewDialog}>
        <DialogPopup className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('apiTokens.guides.ingest.agentPreviewTitle')}</DialogTitle>
            <DialogDescription>
              {t('apiTokens.guides.ingest.agentPreviewDescription')}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <pre className="border-border/60 bg-muted/40 text-foreground overflow-x-auto rounded-lg border p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {ingestAgentInstruction}
            </pre>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={ingestLlmsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(buttonVariants({ variant: 'outline', size: 'xs' }))}
              >
                <FileText />
                <span>{t('apiTokens.guides.ingest.openLlmsTxt')}</span>
                <ExternalLink className="size-3 opacity-70" />
              </a>
              <ApiDocsNavLink
                to="/api-docs#ingest"
                className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }))}
              >
                <BookOpen />
                <span>{t('apiTokens.guides.apiDocs')}</span>
                <ExternalLink className="size-3 opacity-70" />
              </ApiDocsNavLink>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose className={buttonVariants({ variant: 'ghost' })}>
              {t('common:actions.close')}
            </DialogClose>
            <Button
              onClick={() => void copy('ingest-agent-instruction-modal', ingestAgentInstruction)}
            >
              {copiedKey === 'ingest-agent-instruction-modal' ? (
                <>
                  <Check />
                  <span>{copiedLabel}</span>
                </>
              ) : (
                <>
                  <Copy />
                  <span>{t('apiTokens.guides.ingest.copyAgentInstruction')}</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Revoke Confirmation Dialog */}
      <AlertDialog
        open={showRevokeDialog}
        onOpenChange={(open) => {
          setShowRevokeDialog(open)
          if (!open) {
            setRevokeError(null)
            setTokenToRevoke(null)
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('apiTokens.revokeTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('apiTokens.revokeDescription', { name: tokenToRevoke?.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revokeError && (
            <div className="px-6 pt-2">
              <Alert variant="error">
                <AlertCircle />
                <AlertDescription>{revokeError}</AlertDescription>
              </Alert>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogClose className={buttonVariants({ variant: 'ghost' })}>
              {t('common:actions.cancel')}
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => void confirmRevoke()}
              disabled={revokeMutation.isPending}
            >
              {revokeMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('apiTokens.revoke')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  )
}
