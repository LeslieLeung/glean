import { create } from 'zustand'
import {
  getDesktopBridge,
  type DesktopUpdateChannel,
  type DesktopUpdateInfo,
} from '@glean/api-client'

export type DesktopUpdateStatus =
  'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'error'

export interface DesktopUpdateProgress {
  downloaded: number
  total?: number
}

interface DesktopUpdateStoreState {
  status: DesktopUpdateStatus
  channel: DesktopUpdateChannel
  currentVersion: string
  lastCheckedAt: string | null
  updateInfo: DesktopUpdateInfo | null
  downloadProgress: DesktopUpdateProgress | null
  error: string | null
  isInitialized: boolean
  isSwitchingChannel: boolean
  initialize: (options?: { backgroundCheck?: boolean }) => Promise<void>
  setChannel: (channel: DesktopUpdateChannel) => Promise<void>
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>
  installOrDownloadUpdate: () => Promise<void>
  openReleasePage: () => Promise<void>
  reset: () => void
}

const DEFAULT_RELEASES_URL = 'https://github.com/LeslieLeung/glean/releases'

const INITIAL_DATA = {
  status: 'idle' as DesktopUpdateStatus,
  channel: 'stable' as DesktopUpdateChannel,
  currentVersion: import.meta.env.VITE_APP_VERSION || 'dev',
  lastCheckedAt: null as string | null,
  updateInfo: null as DesktopUpdateInfo | null,
  downloadProgress: null as DesktopUpdateProgress | null,
  error: null as string | null,
  isInitialized: false,
  isSwitchingChannel: false,
}

let resetGeneration = 0
let requestSequence = 0
let initializePromise: Promise<void> | null = null
let pendingChannelSwitch: Promise<boolean> | null = null
let pendingCheck: Promise<void> | null = null
let pendingCheckSilent = false

export const useDesktopUpdateStore = create<DesktopUpdateStoreState>((set, get) => ({
  ...INITIAL_DATA,

  initialize: async (options) => {
    const bridge = getDesktopBridge()
    if (!bridge) {
      return
    }
    if (get().isInitialized) {
      return
    }
    if (initializePromise) {
      await initializePromise
      return
    }

    const gen = resetGeneration
    const generation = requestSequence
    const initPromise = (async () => {
      const [platformResult, channelResult] = await Promise.allSettled([
        bridge.getPlatform(),
        bridge.getUpdateChannel ? bridge.getUpdateChannel() : Promise.resolve('stable' as const),
      ])

      if (gen !== resetGeneration || generation !== requestSequence) {
        return
      }

      const currentVersion =
        platformResult.status === 'fulfilled' && platformResult.value.version
          ? platformResult.value.version
          : get().currentVersion
      const channel: DesktopUpdateChannel =
        channelResult.status === 'fulfilled' && channelResult.value === 'prerelease'
          ? 'prerelease'
          : 'stable'

      set({
        currentVersion,
        channel,
        isInitialized: true,
      })

      if (options?.backgroundCheck && !import.meta.env.DEV) {
        void get().checkForUpdates({ silent: true })
      }
    })()

    initializePromise = initPromise
    try {
      await initPromise
    } finally {
      if (gen === resetGeneration && initializePromise === initPromise) {
        initializePromise = null
      }
    }
  },

  setChannel: async (channel) => {
    const bridge = getDesktopBridge()
    if (!bridge) {
      return
    }

    const { status, isSwitchingChannel, channel: currentChannel } = get()
    if (
      isSwitchingChannel ||
      pendingChannelSwitch ||
      (pendingCheck && !pendingCheckSilent) ||
      status === 'checking' ||
      status === 'downloading'
    ) {
      return
    }
    if (channel === currentChannel) {
      return
    }

    const gen = resetGeneration
    requestSequence += 1
    if (pendingCheckSilent) {
      pendingCheck = null
      pendingCheckSilent = false
    }
    set({ isSwitchingChannel: true, error: null })

    const switchPromise = (async (): Promise<boolean> => {
      try {
        const savedChannel = bridge.setUpdateChannel
          ? await bridge.setUpdateChannel(channel)
          : channel
        if (gen !== resetGeneration) {
          return false
        }
        set({
          channel: savedChannel,
          status: 'idle',
          updateInfo: null,
          downloadProgress: null,
          error: null,
        })
        return true
      } catch (error) {
        if (gen !== resetGeneration) {
          return false
        }
        set({
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
        return false
      } finally {
        if (gen === resetGeneration) {
          set({ isSwitchingChannel: false })
        }
      }
    })()

    pendingChannelSwitch = switchPromise
    try {
      await switchPromise
    } finally {
      if (gen === resetGeneration && pendingChannelSwitch === switchPromise) {
        pendingChannelSwitch = null
      }
    }
  },

  checkForUpdates: async (options) => {
    const bridge = getDesktopBridge()
    if (!bridge?.checkForUpdates) {
      return
    }

    if (pendingCheck) {
      if (!options?.silent && pendingCheckSilent) {
        pendingCheckSilent = false
        if (get().status !== 'downloading') {
          set({
            status: 'checking',
            error: null,
            downloadProgress: null,
          })
        }
      }
      await pendingCheck
      return
    }

    const gen = resetGeneration
    pendingCheckSilent = Boolean(options?.silent)
    const runCheck = (async () => {
      let checkSeq: number | null = null
      try {
        if (initializePromise) {
          await initializePromise
          if (gen !== resetGeneration) {
            return
          }
        }

        if (pendingChannelSwitch) {
          const switched = await pendingChannelSwitch
          if (gen !== resetGeneration || !switched) {
            return
          }
        }

        const { status, channel, isSwitchingChannel } = get()
        if (isSwitchingChannel || status === 'checking' || status === 'downloading') {
          return
        }

        const nextSeq = ++requestSequence
        checkSeq = nextSeq
        if (!pendingCheckSilent) {
          set({
            status: 'checking',
            error: null,
            downloadProgress: null,
          })
        }

        const result = await bridge.checkForUpdates!(channel)
        if (gen !== resetGeneration || nextSeq !== requestSequence) {
          return
        }

        const nowIso = new Date().toISOString()
        const currentVersion = result.currentVersion || get().currentVersion

        if (result.error) {
          if (pendingCheckSilent) {
            return
          }
          set({
            status: 'error',
            currentVersion,
            lastCheckedAt: nowIso,
            updateInfo: null,
            downloadProgress: null,
            error: result.error,
          })
          return
        }

        if (result.available && result.version) {
          set({
            status: 'available',
            currentVersion,
            lastCheckedAt: nowIso,
            updateInfo: result,
            downloadProgress: null,
            error: null,
          })
          return
        }

        if (pendingCheckSilent) {
          set({
            currentVersion,
            lastCheckedAt: nowIso,
          })
          return
        }

        set({
          status: 'not-available',
          currentVersion,
          lastCheckedAt: nowIso,
          updateInfo: null,
          downloadProgress: null,
          error: null,
        })
      } catch (error) {
        if (
          gen !== resetGeneration ||
          (checkSeq !== null && checkSeq !== requestSequence) ||
          pendingCheckSilent
        ) {
          return
        }
        set({
          status: 'error',
          lastCheckedAt: new Date().toISOString(),
          downloadProgress: null,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()

    pendingCheck = runCheck
    try {
      await runCheck
    } finally {
      if (gen === resetGeneration && pendingCheck === runCheck) {
        pendingCheck = null
        pendingCheckSilent = false
      }
    }
  },

  installOrDownloadUpdate: async () => {
    const bridge = getDesktopBridge()
    const { updateInfo, status } = get()
    if (!bridge || !updateInfo || status === 'downloading') {
      return
    }

    if (updateInfo.canAutoInstall && bridge.downloadAndInstallUpdate) {
      const gen = resetGeneration
      const nextSeq = ++requestSequence
      if (pendingCheckSilent) {
        pendingCheck = null
        pendingCheckSilent = false
      }
      set({
        status: 'downloading',
        downloadProgress: { downloaded: 0 },
        error: null,
      })
      try {
        const result = await bridge.downloadAndInstallUpdate((progress) => {
          if (gen === resetGeneration && nextSeq === requestSequence) {
            set({ downloadProgress: progress })
          }
        })
        if (gen !== resetGeneration || nextSeq !== requestSequence) {
          return
        }
        if (!result.success) {
          set({
            status: 'error',
            downloadProgress: null,
            error: result.error || 'Failed to download update',
          })
        }
      } catch (error) {
        if (gen !== resetGeneration || nextSeq !== requestSequence) {
          return
        }
        set({
          status: 'error',
          downloadProgress: null,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    const targetUrl = updateInfo.downloadUrl || updateInfo.releaseUrl || DEFAULT_RELEASES_URL
    try {
      await bridge.openExternalUrl(targetUrl)
    } catch (error) {
      set({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  openReleasePage: async () => {
    const bridge = getDesktopBridge()
    const targetUrl = get().updateInfo?.releaseUrl || DEFAULT_RELEASES_URL
    if (bridge) {
      await bridge.openExternalUrl(targetUrl)
    } else if (typeof window !== 'undefined') {
      window.open(targetUrl, '_blank', 'noopener,noreferrer')
    }
  },

  reset: () => {
    resetGeneration += 1
    requestSequence += 1
    initializePromise = null
    pendingChannelSwitch = null
    pendingCheck = null
    pendingCheckSilent = false
    set({ ...INITIAL_DATA })
  },
}))
