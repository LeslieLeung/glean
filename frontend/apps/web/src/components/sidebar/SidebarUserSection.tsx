import { Link } from 'react-router-dom'
import { useTranslation } from '@glean/i18n'
import { Button } from '@glean/ui'
import { Settings, LogOut } from 'lucide-react'
import type { User } from '@glean/types'

interface SidebarUserSectionProps {
  user: User | null
  isSidebarOpen: boolean
  isMobileSidebarOpen: boolean
  isSettingsActive: boolean
  hasUpdateAvailable?: boolean
  onLogoutClick: () => void
}

export function SidebarUserSection({
  user,
  isSidebarOpen,
  isMobileSidebarOpen,
  isSettingsActive,
  hasUpdateAvailable = false,
  onLogoutClick,
}: SidebarUserSectionProps) {
  const { t } = useTranslation('feeds')

  const displayName = user?.name || user?.username || user?.email || user?.phone || 'User'
  const avatarInitial = Array.from(displayName)[0].toUpperCase()
  // Show contact info (email/phone) if not already displayed as primary name
  const showContactInfo = user?.username || user?.name
  const contactInfo = showContactInfo ? user?.email || user?.phone : null

  return (
    <div className="border-border border-t p-2 md:p-3">
      <div className="mb-2 space-y-0.5 md:mb-3">
        <NavLink
          to="/settings"
          icon={<Settings className="h-5 w-5" />}
          label={t('sidebar.settings')}
          isOpen={isSidebarOpen || isMobileSidebarOpen}
          isActive={isSettingsActive}
          hasBadge={hasUpdateAvailable}
        />
      </div>

      {isSidebarOpen || isMobileSidebarOpen ? (
        <div className="bg-muted/50 rounded-lg p-2.5 md:p-3">
          <div className="flex items-center justify-between gap-2.5 md:gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2.5 md:gap-3">
              <div className="from-primary to-primary/85 text-primary-foreground flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-sm font-medium shadow-md md:h-10 md:w-10">
                {avatarInitial}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-foreground truncate text-sm font-medium">{displayName}</p>
                {contactInfo && (
                  <p className="text-muted-foreground truncate text-xs">{contactInfo}</p>
                )}
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onLogoutClick}
              title={t('sidebar.logout') || 'Sign out'}
              className="text-muted-foreground hover:text-foreground shrink-0"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2">
          <div className="from-primary to-primary/85 text-primary-foreground flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br font-medium shadow-md">
            {avatarInitial}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onLogoutClick}
            title={t('sidebar.logout') || 'Sign out'}
            className="text-muted-foreground hover:text-foreground"
          >
            <LogOut className="h-4 w-4" />
          </Button>
        </div>
      )}
    </div>
  )
}

interface NavLinkProps {
  to: string
  icon: React.ReactNode
  label: string
  isOpen: boolean
  isActive: boolean
  hasBadge?: boolean
}

function NavLink({ to, icon, label, isOpen, isActive, hasBadge = false }: NavLinkProps) {
  return (
    <Link
      to={to}
      className={`group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-all duration-200 md:gap-3 md:px-3 md:py-2.5 ${
        isActive
          ? 'bg-primary/10 text-primary shadow-sm'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      } ${!isOpen ? 'justify-center' : ''}`}
      title={!isOpen ? label : undefined}
    >
      <span
        className={`relative shrink-0 ${isActive ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground'}`}
      >
        {icon}
        {hasBadge && !isOpen && (
          <span
            aria-hidden="true"
            className="bg-primary ring-card absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2"
          />
        )}
      </span>
      {isOpen && <span>{label}</span>}
      {isOpen && (isActive || hasBadge) && (
        <span className="bg-primary ml-auto h-1.5 w-1.5 rounded-full" />
      )}
    </Link>
  )
}
