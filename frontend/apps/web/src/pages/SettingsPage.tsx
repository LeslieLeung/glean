import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { useAuthStore } from '../stores/authStore'
import { useThemeStore } from '../stores/themeStore'
import { useLanguageStore } from '../stores/languageStore'
import {
  User,
  Mail,
  Shield,
  CheckCircle,
  AlertCircle,
  Clock,
  Loader2,
  Eye,
  Sun,
  Moon,
  Monitor,
  ListChecks,
  Sparkles,
  Languages,
  Key,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Server,
  RefreshCw,
} from 'lucide-react'
import {
  Label,
  Button,
  Tabs,
  TabsList,
  TabsTab,
  TabsPanel,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  Switch,
} from '@glean/ui'
import { SubscriptionsTab } from '../components/tabs/SubscriptionsTab'
import { ReadingTab } from '../components/tabs/ReadingTab'
import { PreferenceTab } from '../components/tabs/PreferenceTab'
import { APITokensTab } from '../components/tabs/APITokensTab'
import { UpdatesTab } from '../components/tabs/UpdatesTab'
import { ApiConfigDialog } from '../components/ApiConfigDialog'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { useDesktopUpdateStore } from '../stores/desktopUpdateStore'
import { isDesktopApp } from '@glean/api-client'
import { ProfileEditDialog } from '../components/dialogs/ProfileEditDialog'
import { useTranslation } from '@glean/i18n'

/**
 * Settings page.
 *
 * User profile and application settings with tabs layout.
 */
export default function SettingsPage() {
  const { t } = useTranslation('settings')
  const { t: tCommon } = useTranslation('common')
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const sectionId = searchParams.get('section')
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const isWideLayout = useMediaQuery('(min-width: 64rem)')
  const { user, updateSettings, isLoading } = useAuthStore()
  const { theme, setTheme, lightPalette, darkPalette, setLightPalette, setDarkPalette } =
    useThemeStore()
  const { language, setLanguage } = useLanguageStore()
  const { apiUrl: desktopServerUrl } = useServerConfigStore()
  const isDesktop = isDesktopApp()
  const desktopUpdateStatus = useDesktopUpdateStore((store) => store.status)
  const desktopCurrentVersion = useDesktopUpdateStore((store) => store.currentVersion)
  const isDesktopUpdateInitialized = useDesktopUpdateStore((store) => store.isInitialized)
  const hasDesktopUpdate = isDesktop && desktopUpdateStatus === 'available'
  const [isSaving, setIsSaving] = useState(false)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [profileSaved, setProfileSaved] = useState<'name' | 'password' | null>(null)

  useEffect(() => {
    if (!isWideLayout && sectionId) detailHeading.current?.focus({ preventScroll: true })
  }, [isWideLayout, sectionId])

  // Read later expiration options
  const READ_LATER_OPTIONS = [
    { value: 1, label: t('readLater.cleanupPeriod.1day') },
    { value: 7, label: t('readLater.cleanupPeriod.7days') },
    { value: 30, label: t('readLater.cleanupPeriod.30days') },
    { value: 0, label: t('readLater.cleanupPeriod.never') },
  ]

  // Get current read_later_days from user settings, default to 7
  const currentReadLaterDays = user?.settings?.read_later_days ?? 7
  const showReadLaterRemaining = user?.settings?.show_read_later_remaining ?? true

  const handleReadLaterDaysChange = async (days: number) => {
    setIsSaving(true)
    setSaveSuccess(false)
    try {
      await updateSettings({ read_later_days: days })
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 2000)
    } catch {
      // Error is handled by the store
    } finally {
      setIsSaving(false)
    }
  }

  const handleToggleShowRemaining = async () => {
    setIsSaving(true)
    setSaveSuccess(false)
    try {
      await updateSettings({ show_read_later_remaining: !showReadLaterRemaining })
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 2000)
    } catch {
      // Error is handled by the store
    } finally {
      setIsSaving(false)
    }
  }

  const renderProfile = () => {
    const displayName = user?.name || user?.username || undefined
    // Display priority: email > phone for contact info
    const contactInfo = user?.email || user?.phone || t('profile.notSet')

    return (
      <div className="stagger-children space-y-5">
        {/* Name */}
        <div className="animate-fade-in">
          <Label className="text-muted-foreground mb-2 block text-sm font-medium">
            {t('profile.name')}
          </Label>
          <div className="from-muted/50 to-muted/30 ring-border/50 hover:ring-primary/20 flex items-center gap-3 rounded-xl bg-gradient-to-br p-4 ring-1 transition-all">
            <div className="bg-primary/10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
              <User className="text-primary h-5 w-5" />
            </div>
            <span className="text-foreground min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
              {displayName || t('profile.notSet')}
            </span>
            {user && (
              <ProfileEditDialog
                field="name"
                name={displayName}
                onSaved={() => setProfileSaved('name')}
              />
            )}
          </div>
        </div>

        {/* Contact Info (Email or Phone) */}
        <div className="animate-fade-in" style={{ animationDelay: '50ms' }}>
          <Label className="text-muted-foreground mb-2 block text-sm font-medium">
            {user?.email ? t('profile.email') : t('profile.phone')}
          </Label>
          <div className="from-muted/50 to-muted/30 ring-border/50 hover:ring-primary/20 flex items-center gap-3 rounded-xl bg-gradient-to-br p-4 ring-1 transition-all">
            <div className="bg-primary/10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
              <Mail className="text-primary h-5 w-5" />
            </div>
            <span className="text-foreground min-w-0 font-medium [overflow-wrap:anywhere]">
              {contactInfo}
            </span>
          </div>
        </div>

        {user?.has_local_password && (
          <div className="animate-fade-in">
            <Label className="text-muted-foreground mb-2 block text-sm font-medium">
              {t('profile.password')}
            </Label>
            <div className="from-muted/50 to-muted/30 ring-border/50 hover:ring-primary/20 flex items-center justify-between gap-3 rounded-xl bg-gradient-to-br p-4 ring-1 transition-all">
              <div className="bg-primary/10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
                <Key className="text-primary h-5 w-5" />
              </div>
              <ProfileEditDialog field="password" onSaved={() => setProfileSaved('password')} />
            </div>
          </div>
        )}

        {profileSaved && (
          <p role="status" className="text-muted-foreground text-sm">
            {t(profileSaved === 'name' ? 'profile.nameSaved' : 'profile.passwordSaved')}
          </p>
        )}

        {/* Account Status */}
        <div className="animate-fade-in" style={{ animationDelay: '100ms' }}>
          <Label className="text-muted-foreground mb-2 block text-sm font-medium">
            {t('profile.accountStatus')}
          </Label>
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium shadow-sm ring-1 transition-all ${
                user?.is_active
                  ? 'bg-success/10 text-success ring-success/20 hover:bg-success/20'
                  : 'bg-destructive/10 text-destructive ring-destructive/20 hover:bg-destructive/20'
              }`}
            >
              {user?.is_active ? (
                <CheckCircle className="h-3.5 w-3.5" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5" />
              )}
              {user?.is_active ? t('profile.active') : t('profile.inactive')}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium shadow-sm ring-1 transition-all ${
                user?.is_verified
                  ? 'bg-primary/10 text-primary ring-primary/20 hover:bg-primary/20'
                  : 'bg-muted/50 text-muted-foreground ring-border/50 hover:bg-muted'
              }`}
            >
              <Shield className="h-3.5 w-3.5" />
              {user?.is_verified ? t('profile.verified') : t('profile.notVerified')}
            </span>
          </div>
        </div>

        {/* Language */}
        <div className="animate-fade-in" style={{ animationDelay: '150ms' }}>
          <Label className="text-muted-foreground mb-2 block text-sm font-medium">
            {t('profile.language')}
          </Label>
          <div className="from-muted/50 to-muted/30 ring-border/50 hover:ring-primary/20 flex items-center gap-3 rounded-xl bg-gradient-to-br p-4 ring-1 transition-all">
            <div className="bg-primary/10 flex h-10 w-10 items-center justify-center rounded-lg">
              <Languages className="text-primary h-5 w-5" />
            </div>
            <Select
              value={language}
              onValueChange={(value) => setLanguage(value as 'en' | 'zh-CN')}
            >
              <SelectTrigger className="flex-1">
                <SelectValue>{language === 'en' ? '🇺🇸 English' : '🇨🇳 简体中文'}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="en">🇺🇸 English</SelectItem>
                <SelectItem value="zh-CN">🇨🇳 简体中文</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Desktop Backend Server */}
        {isDesktopApp() && (
          <div className="animate-fade-in" style={{ animationDelay: '200ms' }}>
            <Label className="text-muted-foreground mb-2 block text-sm font-medium">
              {t('profile.server')}
            </Label>
            <div className="from-muted/50 to-muted/30 ring-border/50 hover:ring-primary/20 flex items-center justify-between gap-3 rounded-xl bg-gradient-to-br p-4 ring-1 transition-all">
              <div className="flex min-w-0 items-center gap-3">
                <div className="bg-primary/10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
                  <Server className="text-primary h-5 w-5" />
                </div>
                <span className="text-foreground min-w-0 truncate font-mono text-sm font-medium">
                  {desktopServerUrl || t('profile.notSet')}
                </span>
              </div>
              <ApiConfigDialog>
                <Button variant="outline" size="sm" className="shrink-0">
                  {t('profile.changeServer')}
                </Button>
              </ApiConfigDialog>
            </div>
          </div>
        )}
      </div>
    )
  }

  const renderReadLater = () => (
    <div className="stagger-children space-y-6">
      <div className="animate-fade-in">
        <Label className="text-muted-foreground mb-2 block text-sm font-medium">
          {t('readLater.autoCleanup')}
        </Label>
        <p className="text-muted-foreground/80 mb-4 text-sm">{t('readLater.autoCleanupDesc')}</p>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          {READ_LATER_OPTIONS.map((option, index) => (
            <Button
              key={option.value}
              variant={currentReadLaterDays === option.value ? 'default' : 'outline'}
              size="sm"
              onClick={() => handleReadLaterDaysChange(option.value)}
              disabled={isSaving || isLoading}
              aria-pressed={currentReadLaterDays === option.value}
              className={`min-h-11 min-w-0 transition-all sm:min-w-[100px] lg:min-h-0 ${
                currentReadLaterDays === option.value ? 'btn-glow' : ''
              }`}
              style={{ animationDelay: `${index * 30}ms` }}
            >
              {isSaving && currentReadLaterDays !== option.value ? null : currentReadLaterDays ===
                  option.value && isSaving ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : null}
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Show remaining time toggle */}
      <div
        className="border-border/50 from-muted/30 to-muted/10 ring-border/20 animate-fade-in rounded-xl border bg-gradient-to-br p-3 ring-1 sm:p-5"
        style={{ animationDelay: '100ms' }}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="bg-primary/10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
              <Eye className="text-primary h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <Label className="text-foreground block text-sm font-medium">
                {t('readLater.showRemainingTime')}
              </Label>
              <p className="text-muted-foreground text-xs">
                {t('readLater.showRemainingTimeDesc')}
              </p>
            </div>
          </div>
          <Switch
            aria-label={t('readLater.showRemainingTime')}
            checked={showReadLaterRemaining}
            onCheckedChange={handleToggleShowRemaining}
            disabled={isSaving || isLoading}
          />
        </div>
      </div>

      {saveSuccess && (
        <div className="animate-fade-in bg-success/10 text-success ring-success/20 flex items-center gap-2 rounded-lg px-4 py-3 text-sm ring-1">
          <CheckCircle className="h-4 w-4" />
          {t('readLater.settingsSaved')}
        </div>
      )}
    </div>
  )

  const renderAppearance = () => {
    const modes = [
      { value: 'light', icon: Sun, label: t('appearance.light') },
      { value: 'dark', icon: Moon, label: t('appearance.dark') },
      { value: 'system', icon: Monitor, label: t('appearance.auto') },
    ] as const

    const palettes = [
      {
        mode: 'light',
        label: t('appearance.lightPalette'),
        options: [
          {
            label: t('appearance.classic'),
            selected: lightPalette === 'classic',
            select: () => setLightPalette('classic'),
            palette: undefined,
          },
          {
            label: 'Morning Haze',
            selected: lightPalette === 'morning-haze',
            select: () => setLightPalette('morning-haze'),
            palette: 'morning-haze',
          },
        ],
      },
      {
        mode: 'dark',
        label: t('appearance.darkPalette'),
        options: [
          {
            label: t('appearance.classic'),
            selected: darkPalette === 'classic',
            select: () => setDarkPalette('classic'),
            palette: undefined,
          },
          {
            label: 'Midnight',
            selected: darkPalette === 'midnight',
            select: () => setDarkPalette('midnight'),
            palette: 'midnight',
          },
        ],
      },
    ]

    return (
      <div className="w-full max-w-2xl space-y-6">
        <fieldset>
          <legend className="text-foreground mb-3 text-sm font-semibold">
            {t('appearance.mode')}
          </legend>
          <div className="bg-muted grid grid-cols-3 gap-1 rounded-xl p-1">
            {modes.map(({ value, icon: Icon, label }) => (
              <label key={value} className="cursor-pointer">
                <input
                  type="radio"
                  name="appearance-mode"
                  className="peer sr-only"
                  checked={theme === value}
                  onChange={() => setTheme(value)}
                />
                <span className="text-muted-foreground peer-checked:bg-card peer-checked:text-foreground peer-focus-visible:ring-ring flex min-h-10 items-center justify-center gap-2 rounded-lg px-2 text-sm font-medium peer-checked:shadow-sm peer-focus-visible:ring-2">
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  {label}
                </span>
              </label>
            ))}
          </div>
          {theme === 'system' && (
            <p className="text-muted-foreground mt-2 text-sm">{t('appearance.autoHelp')}</p>
          )}
        </fieldset>

        <div className="grid gap-5 sm:grid-cols-2">
          {palettes.map(({ mode, label, options }) => (
            <fieldset key={mode} className="min-w-0">
              <legend className="text-foreground mb-3 text-sm font-semibold">{label}</legend>
              <div className="grid grid-cols-2 gap-2">
                {options.map(({ label, selected, select, palette }) => (
                  <label key={label} className="cursor-pointer">
                    <input
                      type="radio"
                      name={`appearance-${mode}-palette`}
                      className="peer sr-only"
                      checked={selected}
                      onChange={select}
                    />
                    <span className="border-border bg-card/50 peer-checked:border-primary peer-checked:bg-primary/5 peer-focus-visible:ring-ring hover:bg-accent flex h-full min-w-0 flex-col gap-2 rounded-xl border p-2 transition-colors peer-focus-visible:ring-2">
                      <span
                        className="bg-sky border-border flex h-14 gap-1.5 rounded-md border p-2"
                        data-theme={mode}
                        data-palette={palette}
                        aria-hidden="true"
                      >
                        <span className="bg-sidebar w-1/4 rounded-sm" />
                        <span className="bg-card flex flex-1 flex-col justify-center gap-1 rounded-sm p-1.5">
                          <span className="bg-foreground/30 h-1 w-2/3 rounded-full" />
                          <span className="bg-primary h-1.5 w-1/3 rounded-full" />
                        </span>
                      </span>
                      <span className="text-foreground flex min-h-5 items-center justify-between gap-1 text-xs font-medium">
                        {label}
                        {selected && (
                          <CheckCircle
                            className="text-primary size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      </div>
    )
  }

  const sections = [
    {
      id: 'profile',
      label: t('tabs.profile'),
      description: t('profile.desc'),
      icon: User,
      render: renderProfile,
    },
    {
      id: 'appearance',
      label: t('tabs.appearance'),
      description: t('appearance.desc'),
      icon: Sun,
      render: renderAppearance,
    },
    {
      id: 'reading',
      label: t('tabs.reading'),
      description: t('reading.desc'),
      icon: BookOpen,
      render: () => <ReadingTab />,
    },
    {
      id: 'read-later',
      label: t('tabs.readLater'),
      description: t('readLater.desc'),
      icon: Clock,
      render: renderReadLater,
    },
    {
      id: 'manage-feeds',
      label: t('tabs.manageFeeds'),
      description: t('manageFeeds.desc'),
      icon: ListChecks,
      render: () => <SubscriptionsTab />,
    },
    {
      id: 'preferences',
      label: t('preferences.title'),
      description: t('preferences.desc'),
      icon: Sparkles,
      render: () => <PreferenceTab />,
    },
    {
      id: 'api-tokens',
      label: t('tabs.apiTokens'),
      description: t('apiTokens.desc'),
      icon: Key,
      render: () => <APITokensTab />,
    },
    ...(isDesktop
      ? [
          {
            id: 'updates',
            label: t('tabs.updates'),
            description: t('updates.desc'),
            icon: RefreshCw,
            render: () => <UpdatesTab />,
            hasIndicator: hasDesktopUpdate,
          },
        ]
      : []),
  ]
  const section = sections.find(({ id }) => id === sectionId)
  const displayVersion =
    isDesktop && isDesktopUpdateInitialized
      ? desktopCurrentVersion
      : import.meta.env.VITE_APP_VERSION || 'dev'
  const version = t('version', { version: displayVersion })

  if (!isWideLayout) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-settings-detail={section ? '' : undefined}>
        {section && (
          <header className="border-border bg-card flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
            <button
              type="button"
              aria-label={tCommon('actions.back')}
              onClick={() => {
                if (location.state?.fromSettingsOverview) navigate(-1)
                else navigate('/settings', { replace: true })
              }}
              className="text-muted-foreground hover:bg-accent hover:text-foreground flex size-11 shrink-0 items-center justify-center rounded-lg"
            >
              <ChevronLeft className="size-5" />
            </button>
            <h1
              ref={detailHeading}
              tabIndex={-1}
              className="font-display text-foreground min-w-0 text-lg font-semibold outline-none"
            >
              {section.label}
            </h1>
          </header>
        )}
        <div key={section?.id} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-2xl px-4 py-5 sm:px-6">
            {section ? (
              section.render()
            ) : (
              <>
                <h1 className="font-display text-foreground mb-4 text-2xl font-bold">
                  {t('title')}
                </h1>
                <nav
                  aria-label={t('title')}
                  className="border-border bg-card divide-border divide-y overflow-hidden rounded-xl border"
                >
                  {sections.map(({ id, label, description, icon: Icon, hasIndicator }) => (
                    <Link
                      key={id}
                      to={`?section=${id}`}
                      state={{ fromSettingsOverview: true }}
                      className="hover:bg-accent focus-visible:bg-accent flex min-h-16 items-center gap-3 px-3 py-2.5 outline-none sm:px-4"
                    >
                      <span className="bg-primary/10 text-primary relative flex size-9 shrink-0 items-center justify-center rounded-lg">
                        <Icon className="size-4" />
                        {hasIndicator && (
                          <span
                            aria-hidden="true"
                            className="bg-primary ring-card absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2"
                          />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="text-foreground block text-sm font-semibold">{label}</span>
                        <span className="text-muted-foreground block text-xs">{description}</span>
                      </span>
                      <ChevronRight className="text-muted-foreground size-4 shrink-0" />
                    </Link>
                  ))}
                </nav>
                <p className="text-muted-foreground py-4 text-center text-xs">{version}</p>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col p-8">
      <div className="mb-2 flex items-center gap-4">
        <div className="from-primary/20 to-primary/5 ring-primary/20 flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br ring-1">
          <User className="text-primary h-6 w-6" />
        </div>
        <div>
          <h1 className="font-display text-foreground text-3xl font-bold">{t('title')}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
        </div>
      </div>

      <Tabs
        key={section?.id}
        defaultValue={section?.id ?? 'profile'}
        orientation="vertical"
        className="border-border/50 bg-card/50 min-h-0 w-full flex-1 gap-0 overflow-hidden rounded-2xl border shadow-xl"
      >
        <div className="border-border/50 from-muted/30 to-muted/10 w-56 shrink-0 overflow-y-auto border-r bg-gradient-to-br">
          <TabsList variant="underline" className="w-full gap-1 p-3">
            {sections.map(({ id, label, icon: Icon, hasIndicator }) => (
              <TabsTab
                key={id}
                value={id}
                className="hover:bg-accent/80 data-active:bg-primary/10 data-active:text-primary w-full flex-none justify-start gap-2.5 px-3 py-2.5"
              >
                <Icon className="size-4" />
                <span>{label}</span>
                {hasIndicator && (
                  <span
                    aria-hidden="true"
                    className="bg-primary ml-auto size-2 shrink-0 rounded-full"
                  />
                )}
              </TabsTab>
            ))}
          </TabsList>
        </div>

        <div className="min-w-0 flex-1 overflow-y-auto">
          {sections.map(({ id, label, description, icon: Icon, render }) => (
            <TabsPanel key={id} value={id} className="min-w-0 p-6">
              <div className="mb-8 flex items-center gap-3">
                <div className="bg-primary/10 ring-primary/20 flex size-10 shrink-0 items-center justify-center rounded-xl ring-1">
                  <Icon className="text-primary size-5" />
                </div>
                <div>
                  <h2 className="font-display text-foreground text-2xl font-semibold">{label}</h2>
                  <p className="text-muted-foreground text-sm">{description}</p>
                </div>
              </div>
              {render()}
            </TabsPanel>
          ))}
        </div>
      </Tabs>

      <p className="text-muted-foreground/70 py-3 text-center text-xs">{version}</p>
    </div>
  )
}
