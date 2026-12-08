import { useEffect } from 'react'
import { useTranslation } from '@glean/i18n'
import type { DesktopUpdateChannel } from '@glean/api-client'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Progress,
  ProgressIndicator,
  ProgressTrack,
} from '@glean/ui'
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FlaskConical,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useDesktopUpdateStore } from '../../stores/desktopUpdateStore'

function isPrereleaseVersion(version: string): boolean {
  const cleaned = version.trim().replace(/^v/i, '').split('+')[0] ?? ''
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(cleaned)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / 1024 ** exponent
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`
}

function formatTimestamp(isoString: string | null, locale: string): string | null {
  if (!isoString) return null
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

function formatReleaseDate(releaseDate: string | undefined, locale: string): string | null {
  if (!releaseDate) return null
  const date = new Date(releaseDate)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
}

export function UpdatesTab() {
  const { t, i18n } = useTranslation('settings')
  const {
    status,
    channel,
    currentVersion,
    lastCheckedAt,
    updateInfo,
    downloadProgress,
    error,
    isSwitchingChannel,
    initialize,
    setChannel,
    checkForUpdates,
    installOrDownloadUpdate,
    openReleasePage,
  } = useDesktopUpdateStore()

  useEffect(() => {
    void initialize()
  }, [initialize])

  const locale = i18n.resolvedLanguage || 'en'
  const isBusy = status === 'checking' || status === 'downloading'
  const currentIsPrerelease = isPrereleaseVersion(currentVersion)
  const formattedLastChecked = formatTimestamp(lastCheckedAt, locale)
  const formattedReleaseDate = formatReleaseDate(updateInfo?.date, locale)

  const channelOptions: Array<{
    value: DesktopUpdateChannel
    title: string
    badge: string
    badgeVariant: 'secondary' | 'warning'
    description: string
    icon: typeof ShieldCheck
  }> = [
    {
      value: 'stable',
      title: t('updates.channels.stable.title'),
      badge: t('updates.channels.stable.badge'),
      badgeVariant: 'secondary',
      description: t('updates.channels.stable.desc'),
      icon: ShieldCheck,
    },
    {
      value: 'prerelease',
      title: t('updates.channels.prerelease.title'),
      badge: t('updates.channels.prerelease.badge'),
      badgeVariant: 'warning',
      description: t('updates.channels.prerelease.desc'),
      icon: FlaskConical,
    },
  ]

  const downloadPercent =
    downloadProgress?.total && downloadProgress.total > 0
      ? Math.min(100, Math.max(0, (downloadProgress.downloaded / downloadProgress.total) * 100))
      : 0

  return (
    <div className="max-w-2xl space-y-6">
      {/* Current Version & Primary Actions */}
      <section className="border-border bg-card rounded-xl border p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-foreground text-base font-semibold">
                {t('updates.currentVersion')}
              </h3>
              <Badge variant="outline" className="font-mono">
                v{currentVersion}
              </Badge>
              {currentIsPrerelease && (
                <Badge variant="warning">{t('updates.channels.prerelease.badge')}</Badge>
              )}
            </div>
            <p className="text-muted-foreground text-xs">
              {formattedLastChecked
                ? t('updates.lastChecked', { time: formattedLastChecked })
                : t('updates.neverChecked')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {status === 'available' && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isSwitchingChannel}
                  onClick={() => void checkForUpdates()}
                >
                  <RefreshCw className="mr-1.5 h-4 w-4" />
                  {t('updates.actions.checkAgain')}
                </Button>
                <Button
                  size="sm"
                  disabled={isSwitchingChannel}
                  onClick={() => void installOrDownloadUpdate()}
                >
                  <Download className="mr-1.5 h-4 w-4" />
                  {updateInfo?.canAutoInstall
                    ? t('updates.actions.downloadAndInstall')
                    : t('updates.actions.download')}
                </Button>
              </>
            )}

            {status === 'checking' && (
              <Button size="sm" disabled>
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                {t('updates.actions.checking')}
              </Button>
            )}

            {status === 'downloading' && (
              <Button size="sm" disabled>
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                {t('updates.actions.downloading')}
              </Button>
            )}

            {(status === 'idle' || status === 'not-available' || status === 'error') && (
              <Button
                size="sm"
                disabled={isSwitchingChannel}
                onClick={() => void checkForUpdates()}
              >
                <RefreshCw className="mr-1.5 h-4 w-4" />
                {t('updates.actions.checkForUpdates')}
              </Button>
            )}
          </div>
        </div>

        {/* Status feedback */}
        {status === 'not-available' && (
          <Alert variant="success" className="mt-4">
            <CheckCircle2 className="h-4 w-4" />
            <AlertTitle>{t('updates.status.upToDateTitle')}</AlertTitle>
            <AlertDescription>
              {t('updates.status.upToDateDesc', {
                version: `v${currentVersion}`,
                channel:
                  channel === 'prerelease'
                    ? t('updates.channels.prerelease.title')
                    : t('updates.channels.stable.title'),
              })}
            </AlertDescription>
          </Alert>
        )}

        {status === 'available' && updateInfo?.version && (
          <Alert variant="info" className="mt-4">
            <Sparkles className="h-4 w-4" />
            <AlertTitle className="flex flex-wrap items-center gap-2">
              <span>
                {t('updates.status.availableTitle', {
                  version: `v${updateInfo.version}`,
                })}
              </span>
              {updateInfo.isPrerelease && (
                <Badge variant="warning">{t('updates.channels.prerelease.badge')}</Badge>
              )}
            </AlertTitle>
            <AlertDescription className="space-y-2.5">
              <p>
                {formattedReleaseDate
                  ? t('updates.status.availableDescWithDate', { date: formattedReleaseDate })
                  : t('updates.status.availableDesc')}
              </p>
              {updateInfo.body && (
                <div className="border-border/60 bg-background/60 text-foreground max-h-48 overflow-y-auto rounded-lg border p-3 text-xs leading-relaxed break-words whitespace-pre-wrap">
                  {updateInfo.body}
                </div>
              )}
              <div>
                <button
                  type="button"
                  onClick={() => void openReleasePage()}
                  className="text-primary inline-flex items-center gap-1 text-xs font-medium hover:underline"
                >
                  <span>{t('updates.actions.viewReleaseNotes')}</span>
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {status === 'downloading' && (
          <div className="border-border/60 bg-muted/30 mt-4 space-y-2 rounded-lg border p-4">
            <div className="flex items-center justify-between text-sm">
              <span className="text-foreground font-medium">
                {t('updates.status.downloadingTitle', {
                  version: updateInfo?.version ? `v${updateInfo.version}` : '',
                })}
              </span>
              {downloadProgress?.total && downloadProgress.total > 0 && (
                <span className="text-muted-foreground font-mono text-xs">
                  {downloadPercent.toFixed(0)}%
                </span>
              )}
            </div>
            <Progress value={downloadPercent}>
              <ProgressTrack>
                <ProgressIndicator />
              </ProgressTrack>
            </Progress>
            {downloadProgress && (
              <div className="text-muted-foreground flex items-center justify-between text-xs">
                <span>
                  {downloadProgress.total && downloadProgress.total > 0
                    ? `${formatBytes(downloadProgress.downloaded)} / ${formatBytes(downloadProgress.total)}`
                    : formatBytes(downloadProgress.downloaded)}
                </span>
              </div>
            )}
          </div>
        )}

        {status === 'error' && (
          <Alert variant="error" className="mt-4">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('updates.status.errorTitle')}</AlertTitle>
            <AlertDescription>{error || t('updates.status.errorFallback')}</AlertDescription>
          </Alert>
        )}
      </section>

      {/* Update Channel Selection */}
      <section className="border-border bg-card space-y-4 rounded-xl border p-5">
        <div>
          <h3 className="text-foreground text-base font-semibold">{t('updates.channelTitle')}</h3>
          <p className="text-muted-foreground mt-1 text-xs">{t('updates.channelDesc')}</p>
        </div>

        <div
          role="radiogroup"
          aria-label={t('updates.channelTitle')}
          className="grid gap-3 sm:grid-cols-2"
        >
          {channelOptions.map(({ value, title, badge, badgeVariant, description, icon: Icon }) => {
            const isSelected = channel === value
            const disabled = isBusy || isSwitchingChannel
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={disabled}
                onClick={() => void setChannel(value)}
                className={`flex flex-col items-start gap-2 rounded-xl border p-4 text-left transition-all ${
                  isSelected
                    ? 'border-primary/60 bg-primary/5 ring-primary/30 ring-2'
                    : 'border-border bg-background/50 hover:border-primary/30 hover:bg-muted/40'
                } ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`flex size-8 items-center justify-center rounded-lg ${
                        isSelected ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      <Icon className="size-4" />
                    </span>
                    <span className="text-foreground text-sm font-semibold">{title}</span>
                  </div>
                  <Badge variant={badgeVariant}>{badge}</Badge>
                </div>
                <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>
              </button>
            )
          })}
        </div>
      </section>

      {/* Releases Link */}
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => void openReleasePage()}
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs transition-colors"
        >
          <span>{t('updates.viewReleases')}</span>
          <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}
