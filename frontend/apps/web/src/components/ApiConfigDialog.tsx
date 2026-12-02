import { useState, useEffect } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
  DialogClose,
  Input,
  Button,
  Label,
  buttonVariants,
} from '@glean/ui'
import { Server, Loader2, CheckCircle, XCircle, RefreshCw, Globe } from 'lucide-react'
import { useTranslation } from '@glean/i18n'
import { createNamedLogger } from '@glean/logger'
import {
  getDesktopBridge,
  isAllowedApiUrl,
  isDesktopApp,
  normalizeApiUrl,
  type ServerHealthResult,
} from '@glean/api-client'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { useAuthStore } from '../stores/authStore'
import { resetUserData } from '../stores/resetUserData'
import { clearSubscriptionCache } from '../hooks/useSubscriptions'

const logger = createNamedLogger({ name: 'ApiConfigDialog' })

interface ApiConfigDialogProps {
  children: React.ReactElement
  onSaved?: (url: string) => void
}

interface ConnectionStatus {
  status: 'idle' | 'testing' | 'success' | 'error'
  message?: string
  version?: string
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
 * Dialog for viewing, testing, and switching the backend API URL in the Tauri desktop app.
 *
 * Updates the active server seamlessly without forcing a full WebView reload.
 */
export function ApiConfigDialog({ children, onSaved }: ApiConfigDialogProps) {
  const { t } = useTranslation('auth')
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const { apiUrl: currentServerUrl, isAuthenticating, saveServerUrl } = useServerConfigStore()
  const { isAuthenticated, setUser } = useAuthStore()

  const [open, setOpen] = useState(false)
  const [apiUrl, setApiUrl] = useState('')
  const [originalUrl, setOriginalUrl] = useState('')
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>({ status: 'idle' })
  const [isSaving, setIsSaving] = useState(false)

  // Load current API URL when dialog opens
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (open && bridge) {
      bridge
        .getApiUrl()
        .then((url) => {
          const initial = url ?? currentServerUrl ?? ''
          setApiUrl(initial)
          setOriginalUrl(initial)
          setConnectionStatus({ status: 'idle' })
        })
        .catch((error) => {
          logger.error('Failed to load API URL', { error })
          setConnectionStatus({
            status: 'error',
            message: t('config.loadFailed'),
          })
        })
    }
  }, [open, currentServerUrl, t])

  useEffect(() => {
    if (!open) {
      setConnectionStatus({ status: 'idle' })
      setIsSaving(false)
    }
  }, [open])

  if (!isDesktopApp()) {
    return null
  }

  const trimmed = apiUrl.trim()
  const normalized = normalizeApiUrl(trimmed)
  const showNormalizedPreview = Boolean(trimmed && normalized && normalized !== trimmed)
  const hasChanges = Boolean(normalized) && normalized !== normalizeApiUrl(originalUrl)

  const testConnection = async () => {
    if (!trimmed) {
      setConnectionStatus({ status: 'error', message: t('config.urlRequired') })
      return
    }

    if (!isAllowedApiUrl(normalized)) {
      setConnectionStatus({ status: 'error', message: t('config.invalidUrl') })
      return
    }

    const bridge = getDesktopBridge()
    if (!bridge) return

    setConnectionStatus({ status: 'testing', message: t('config.testingConnection') })

    try {
      const result = await bridge.testServerConnection(normalized)
      if (result.ok) {
        setConnectionStatus({
          status: 'success',
          message: t('config.connectionSuccess'),
          version: result.version,
        })
      } else {
        const mapped = resolveHealthError(result)
        setConnectionStatus({
          status: 'error',
          message: mapped.params ? t(mapped.key, mapped.params) : t(mapped.key),
        })
      }
    } catch (error) {
      logger.error('Connection test failed', { error, url: normalized })
      setConnectionStatus({
        status: 'error',
        message: t('config.connectionFailed'),
      })
    }
  }

  const handleSave = async () => {
    if (!trimmed) {
      setConnectionStatus({ status: 'error', message: t('config.urlRequired') })
      return
    }

    if (!isAllowedApiUrl(normalized)) {
      setConnectionStatus({ status: 'error', message: t('config.invalidUrl') })
      return
    }

    setIsSaving(true)

    try {
      const result = await saveServerUrl(normalized)
      if (result.saved) {
        setOriginalUrl(result.normalized)
        setApiUrl(result.normalized)
        setConnectionStatus({
          status: 'success',
          message: t('config.saveSuccess'),
        })

        if (result.changed) {
          queryClient.clear()
          clearSubscriptionCache()
          resetUserData()
          setUser(null)
        }

        onSaved?.(result.normalized)
        setOpen(false)

        if (result.changed && location.pathname !== '/login' && location.pathname !== '/register') {
          navigate('/login', { replace: true })
        }
      } else {
        setConnectionStatus({
          status: 'error',
          message: t('config.saveFailed'),
        })
      }
    } catch (error) {
      logger.error('Failed to save API URL', { error, url: normalized })
      setConnectionStatus({
        status: 'error',
        message: t('config.saveFailed'),
      })
    } finally {
      setIsSaving(false)
    }
  }

  const getConnectionStatusClassName = (status: ConnectionStatus['status']): string => {
    switch (status) {
      case 'testing':
        return 'border-border bg-muted/50 text-muted-foreground'
      case 'success':
        return 'border-success/30 bg-success/10 text-success'
      case 'error':
        return 'border-destructive/30 bg-destructive/10 text-destructive'
      default:
        return ''
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={children} />
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Server className="h-5 w-5" />
            {t('config.title')}
          </DialogTitle>
          <DialogDescription>{t('config.description')}</DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {/* URL Input */}
            <div className="space-y-2">
              <Label htmlFor="api-url" className="text-foreground text-sm font-medium">
                {t('config.serverUrl')}
              </Label>
              <Input
                id="api-url"
                type="text"
                inputMode="url"
                value={apiUrl}
                onChange={(e) => {
                  setApiUrl(e.target.value)
                  setConnectionStatus({ status: 'idle' })
                }}
                placeholder="https://glean.example.com"
                className="w-full"
                disabled={isSaving}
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

            {/* Quick preset */}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isSaving}
                onClick={() => {
                  setApiUrl('http://localhost:8000')
                  setConnectionStatus({ status: 'idle' })
                }}
                className="border-border bg-muted/40 text-muted-foreground hover:border-primary/40 hover:text-foreground inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
              >
                <Server className="h-3 w-3" />
                {t('config.quickLocal')}
              </button>
            </div>

            {isAuthenticated && hasChanges && (
              <p className="text-muted-foreground text-xs">{t('config.switchServerNotice')}</p>
            )}

            {/* Connection Status */}
            {connectionStatus.status !== 'idle' && (
              <div
                className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${getConnectionStatusClassName(connectionStatus.status)}`}
              >
                {connectionStatus.status === 'testing' && (
                  <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
                )}
                {connectionStatus.status === 'success' && (
                  <CheckCircle className="mt-0.5 h-4 w-4 shrink-0" />
                )}
                {connectionStatus.status === 'error' && (
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1">
                  {connectionStatus.message}
                  {connectionStatus.version && ` (v${connectionStatus.version})`}
                </span>
              </div>
            )}
          </div>
        </DialogPanel>

        <DialogFooter variant="bare">
          <DialogClose className={buttonVariants({ variant: 'ghost' })} disabled={isSaving}>
            {t('config.cancel')}
          </DialogClose>
          <Button
            variant="outline"
            onClick={testConnection}
            disabled={connectionStatus.status === 'testing' || !trimmed || isSaving}
          >
            {connectionStatus.status === 'testing' ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="mr-2 h-4 w-4" />
            )}
            {t('config.testConnection')}
          </Button>
          <Button onClick={handleSave} disabled={isSaving || isAuthenticating || !hasChanges}>
            {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('config.saveAndReload')}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}
