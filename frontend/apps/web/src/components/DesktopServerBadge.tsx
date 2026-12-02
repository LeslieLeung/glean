import { Server } from 'lucide-react'
import { useTranslation } from '@glean/i18n'
import { isDesktopApp } from '@glean/api-client'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { ApiConfigDialog } from './ApiConfigDialog'

function formatServerDisplay(apiUrl: string | null): string {
  if (!apiUrl) return ''
  try {
    const parsed = new URL(apiUrl)
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
  } catch {
    return apiUrl
  }
}

/**
 * Compact bar shown on auth screens in desktop mode so users can always see
 * which backend server they are signing into and switch with one click.
 */
export function DesktopServerBadge() {
  const { t } = useTranslation('auth')
  const { apiUrl, isAuthenticating } = useServerConfigStore()

  if (!isDesktopApp()) {
    return null
  }

  return (
    <div className="border-border/60 bg-muted/40 mb-5 flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <span className="bg-success h-2 w-2 shrink-0 rounded-full" />
        <Server className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
        <span className="text-muted-foreground shrink-0">{t('config.currentServer')}:</span>
        <span className="text-foreground truncate font-mono font-medium" title={apiUrl ?? ''}>
          {formatServerDisplay(apiUrl) || t('config.configureServer')}
        </span>
      </div>
      <ApiConfigDialog>
        <button
          type="button"
          disabled={isAuthenticating}
          className="text-primary hover:text-primary/80 shrink-0 font-medium transition-colors"
        >
          {t('config.changeServer')}
        </button>
      </ApiConfigDialog>
    </div>
  )
}
