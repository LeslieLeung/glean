import { create } from 'zustand'
import {
  apiClient,
  getDesktopBridge,
  isAllowedApiUrl,
  normalizeApiUrl,
  tokenStorage,
} from '@glean/api-client'

interface ServerConfigState {
  /** Configured backend server URL in desktop mode, or null if not yet set */
  apiUrl: string | null
  /** Whether the initial desktop server check has completed */
  isInitialized: boolean
  /** True in web mode, or in desktop mode once a valid apiUrl has been saved */
  isConfigured: boolean

  isAuthenticating: boolean
  isSwitching: boolean
  beginAuthentication: () => (() => void) | null
  initialize: () => Promise<void>
  saveServerUrl: (
    rawUrl: string
  ) => Promise<{ saved: boolean; changed: boolean; normalized: string }>
}

export const useServerConfigStore = create<ServerConfigState>((set, get) => ({
  apiUrl: null,
  isInitialized: false,
  isConfigured: false,
  isAuthenticating: false,
  isSwitching: false,

  beginAuthentication: () => {
    const { apiUrl, isAuthenticating, isSwitching } = get()
    if (isSwitching || isAuthenticating) return null
    if (!apiUrl) return () => {}
    set({ isAuthenticating: true })
    return () => set({ isAuthenticating: false })
  },

  initialize: async () => {
    const bridge = getDesktopBridge()
    if (!bridge) {
      set({ apiUrl: null, isInitialized: true, isConfigured: true })
      return
    }

    try {
      const storedUrl = await bridge.getApiUrl()
      const normalized = storedUrl ? normalizeApiUrl(storedUrl) : ''
      if (normalized && isAllowedApiUrl(normalized)) {
        apiClient.setApiUrlCache(normalized)
        set({ apiUrl: normalized, isInitialized: true, isConfigured: true })
      } else {
        apiClient.clearApiUrlCache()
        set({ apiUrl: null, isInitialized: true, isConfigured: false })
      }
    } catch {
      apiClient.clearApiUrlCache()
      set({ apiUrl: null, isInitialized: true, isConfigured: false })
    }
  },

  saveServerUrl: async (rawUrl: string) => {
    const bridge = getDesktopBridge()
    const normalized = normalizeApiUrl(rawUrl)

    if (!bridge || !normalized || !isAllowedApiUrl(normalized)) {
      return { saved: false, changed: false, normalized }
    }

    const { apiUrl: previousUrl, isAuthenticating, isSwitching } = get()
    if (isAuthenticating || isSwitching) {
      return { saved: false, changed: false, normalized }
    }

    set({ isSwitching: true })
    try {
      const changed = previousUrl !== null && previousUrl !== normalized
      const persistServerUrl = async () => {
        if (changed) {
          await tokenStorage.clearTokens()
        }

        const saved = await bridge.setApiUrl(normalized)
        if (!saved) {
          return { saved: false, changed: false, normalized }
        }
        apiClient.setApiUrlCache(normalized)
        return { saved: true, changed, normalized }
      }

      const result = changed
        ? await apiClient.withServerSwitch(persistServerUrl)
        : await persistServerUrl()
      if (result.saved) {
        set({ apiUrl: normalized, isInitialized: true, isConfigured: true })
      }
      return result
    } finally {
      set({ isSwitching: false })
    }
  },
}))
