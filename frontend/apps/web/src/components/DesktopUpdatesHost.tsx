import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from '@glean/i18n'
import { getDesktopBridge } from '@glean/api-client'
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@glean/ui'
import { RefreshCw } from 'lucide-react'
import { useAuthStore } from '../stores/authStore'
import { useDesktopUpdateStore } from '../stores/desktopUpdateStore'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { UpdatesTab } from './tabs/UpdatesTab'

/**
 * Application-level host for desktop update initialization and the native
 * "Check for Updates..." menu entry.
 *
 * Mounted outside `ProtectedRoute` so background update checks and native menu
 * triggers work during first-run server setup, on the login page, or when the
 * configured backend server is unreachable.
 */
export function DesktopUpdatesHost() {
  const { t } = useTranslation('settings')
  const navigate = useNavigate()
  const initializeDesktopUpdates = useDesktopUpdateStore((store) => store.initialize)
  const checkDesktopUpdates = useDesktopUpdateStore((store) => store.checkForUpdates)
  const [dialogOpen, setDialogOpen] = useState(false)

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) {
      return undefined
    }

    void initializeDesktopUpdates({ backgroundCheck: true })

    const unsubscribeMenu =
      bridge.onOpenUpdatesSettings?.(() => {
        const { isConfigured } = useServerConfigStore.getState()
        const { isAuthenticated } = useAuthStore.getState()

        if (isConfigured && isAuthenticated) {
          setDialogOpen(false)
          navigate('/settings?section=updates')
        } else {
          setDialogOpen(true)
        }
        void checkDesktopUpdates()
      }) ?? (() => {})

    return () => {
      unsubscribeMenu()
    }
  }, [initializeDesktopUpdates, checkDesktopUpdates, navigate])

  if (!getDesktopBridge()) {
    return null
  }

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RefreshCw className="text-primary h-5 w-5" />
            {t('updates.title')}
          </DialogTitle>
          <DialogDescription>{t('updates.desc')}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <UpdatesTab />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  )
}
