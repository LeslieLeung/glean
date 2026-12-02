import { useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  CheckCircle,
  Globe,
  Loader2,
  Server,
  Sparkles,
} from 'lucide-react'
import { Button, Input, Label } from '@glean/ui'
import { useTranslation } from '@glean/i18n'
import {
  getDesktopBridge,
  isAllowedApiUrl,
  normalizeApiUrl,
  type ServerHealthResult,
} from '@glean/api-client'
import { useServerConfigStore } from '../stores/serverConfigStore'

interface SetupStatus {
  kind: 'idle' | 'testing' | 'success' | 'error'
  message?: string
  version?: string
  canSaveAnyway?: boolean
}

function resolveHealthError(result: ServerHealthResult): {
  key: string
  params?: Record<string, unknown>
} {
  switch (result.errorCode) {
    case 'invalid_url':
      return { key: 'config.invalidUrl' }
    case 'timeout':
      return { key: 'config.connectionTimeout' }
    case 'http_error':
      return { key: 'config.serverError', params: { status: result.status ?? 'unknown' } }
    case 'invalid_response':
      return { key: 'config.invalidResponse' }
    default:
      return { key: 'config.connectionFailed' }
  }
}

/**
 * First-run desktop onboarding view for connecting to a Glean backend server.
 */
export function ServerSetupPage() {
  const { t } = useTranslation('auth')
  const { saveServerUrl } = useServerConfigStore()

  const [rawUrl, setRawUrl] = useState('')
  const [status, setStatus] = useState<SetupStatus>({ kind: 'idle' })
  const [isSubmitting, setIsSubmitting] = useState(false)

  const trimmed = rawUrl.trim()
  const normalized = normalizeApiUrl(trimmed)
  const showNormalizedPreview = Boolean(trimmed && normalized && normalized !== trimmed)

  const persistServerUrl = async (canSaveAnyway: boolean) => {
    try {
      const result = await saveServerUrl(normalized)
      if (result.saved) return
    } catch {
      // A native persistence error is shown the same way as a rejected save.
    }
    setStatus({ kind: 'error', message: t('config.saveFailed'), canSaveAnyway })
  }

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!trimmed) {
      setStatus({ kind: 'error', message: t('config.urlRequired') })
      return
    }

    if (!isAllowedApiUrl(normalized)) {
      setStatus({ kind: 'error', message: t('config.invalidUrl') })
      return
    }

    const bridge = getDesktopBridge()
    if (!bridge) return

    setIsSubmitting(true)
    setStatus({ kind: 'testing', message: t('config.testingConnection') })

    try {
      const health = await bridge.testServerConnection(normalized)
      if (!health.ok) {
        const mapped = resolveHealthError(health)
        setStatus({
          kind: 'error',
          message: mapped.params ? t(mapped.key, mapped.params) : t(mapped.key),
          canSaveAnyway: true,
        })
        return
      }

      setStatus({
        kind: 'success',
        message: t('config.connectionSuccess'),
        version: health.version,
      })

      await persistServerUrl(false)
    } catch {
      setStatus({
        kind: 'error',
        message: t('config.connectionFailed'),
        canSaveAnyway: true,
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleSaveWithoutTesting = async () => {
    if (!trimmed || !isAllowedApiUrl(normalized)) {
      setStatus({ kind: 'error', message: t('config.invalidUrl') })
      return
    }
    setIsSubmitting(true)
    try {
      await persistServerUrl(true)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="bg-background relative flex min-h-screen items-center justify-center overflow-hidden px-4">
      {/* Drag region for frameless/overlay title bar on macOS */}
      <div data-tauri-drag-region className="fixed inset-x-0 top-0 z-20 h-10" />

      {/* Background decorations */}
      <div className="bg-pattern absolute inset-0" />
      <div className="bg-primary/10 absolute -top-48 -left-48 h-96 w-96 rounded-full blur-3xl" />
      <div className="bg-secondary/10 absolute -right-48 -bottom-48 h-96 w-96 rounded-full blur-3xl" />

      <div className="animate-fade-in relative z-10 w-full max-w-md">
        {/* Branding */}
        <div className="mb-8 text-center">
          <div className="mb-5 flex justify-center">
            <div className="relative">
              <div className="animate-pulse-glow absolute inset-0 rounded-2xl" />
              <img
                src={`${import.meta.env.BASE_URL}glean-logo.png`}
                alt=""
                className="relative size-20"
              />
            </div>
          </div>
          <div className="bg-primary/10 text-primary mb-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium">
            <Sparkles className="h-3.5 w-3.5" />
            <span>{t('config.setup.badge')}</span>
          </div>
          <h1 className="font-display text-foreground text-3xl font-bold tracking-tight">
            {t('config.setup.title')}
          </h1>
          <p className="text-muted-foreground mt-2 text-sm">{t('config.setup.subtitle')}</p>
        </div>

        {/* Setup card */}
        <div className="glass rounded-2xl p-8 shadow-xl">
          <form onSubmit={handleConnect} className="space-y-5">
            <div className="space-y-2">
              <Label htmlFor="setup-server-url" className="text-foreground text-sm font-medium">
                {t('config.serverUrl')}
              </Label>
              <Input
                id="setup-server-url"
                type="text"
                inputMode="url"
                autoComplete="url"
                autoFocus
                value={rawUrl}
                onChange={(e) => {
                  setRawUrl(e.target.value)
                  if (status.kind !== 'idle') {
                    setStatus({ kind: 'idle' })
                  }
                }}
                placeholder="https://glean.example.com"
                disabled={isSubmitting}
                className="w-full"
              />

              {showNormalizedPreview ? (
                <p className="text-primary flex items-center gap-1.5 text-xs">
                  <Globe className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {t('config.normalizedPreview', { url: normalized })}
                  </span>
                </p>
              ) : (
                <p className="text-muted-foreground text-xs">{t('config.urlHint')}</p>
              )}
            </div>

            {/* Quick preset for local server */}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  setRawUrl('http://localhost:8000')
                  setStatus({ kind: 'idle' })
                }}
                className="border-border bg-muted/40 text-muted-foreground hover:border-primary/40 hover:text-foreground inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors"
              >
                <Server className="h-3.5 w-3.5" />
                {t('config.quickLocal')}
              </button>
            </div>

            {/* Connection feedback */}
            {status.kind !== 'idle' && (
              <div
                className={`flex items-start gap-2.5 rounded-lg border p-3 text-sm ${
                  status.kind === 'testing'
                    ? 'border-border bg-muted/50 text-muted-foreground'
                    : status.kind === 'success'
                      ? 'border-success/30 bg-success/10 text-success'
                      : 'border-destructive/30 bg-destructive/10 text-destructive'
                }`}
              >
                {status.kind === 'testing' && (
                  <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
                )}
                {status.kind === 'success' && <CheckCircle className="mt-0.5 h-4 w-4 shrink-0" />}
                {status.kind === 'error' && <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />}
                <span className="min-w-0 flex-1">
                  {status.message}
                  {status.version && ` (v${status.version})`}
                </span>
              </div>
            )}

            <div className="space-y-2.5 pt-1">
              <Button
                type="submit"
                disabled={isSubmitting || !trimmed}
                className="btn-glow w-full py-3 text-base font-semibold"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t('config.setup.connecting')}
                  </>
                ) : (
                  <>
                    {t('config.setup.connectAndContinue')}
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>

              {status.canSaveAnyway && !isSubmitting && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={handleSaveWithoutTesting}
                  className="text-muted-foreground hover:text-foreground w-full text-xs"
                >
                  {t('config.setup.saveAnyway')}
                </Button>
              )}
            </div>
          </form>
        </div>

        <p className="text-muted-foreground mt-8 text-center text-sm">
          Glean — Your personal knowledge sanctuary
        </p>
      </div>
    </div>
  )
}
