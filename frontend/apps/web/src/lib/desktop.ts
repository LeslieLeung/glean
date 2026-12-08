import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import { relaunch } from '@tauri-apps/plugin-process'
import { check as checkUpdater } from '@tauri-apps/plugin-updater'
import {
  apiClient,
  normalizeApiUrl,
  registerDesktopBridge,
  type DesktopBridge,
  type DesktopPlatformInfo,
  type DesktopUpdateChannel,
  type DesktopUpdateInfo,
  type OidcCallbackResult,
  type ServerHealthResult,
} from '@glean/api-client'

/**
 * Detect whether the app is currently running inside the Tauri v2 WebView.
 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * Create the concrete DesktopBridge backed by Tauri v2 commands and plugins.
 */
export function createTauriDesktopBridge(): DesktopBridge {
  return {
    isDesktop: true,

    async getApiUrl(): Promise<string | null> {
      return await invoke<string | null>('get_api_url')
    },

    async setApiUrl(url: string): Promise<boolean> {
      const normalized = normalizeApiUrl(url)
      const saved = await invoke<boolean>('set_api_url', { url: normalized })
      if (saved) {
        apiClient.setApiUrlCache(normalized)
      }
      return saved
    },

    async testServerConnection(url: string): Promise<ServerHealthResult> {
      return await invoke<ServerHealthResult>('check_server_health', { url })
    },

    async getPlatform(): Promise<DesktopPlatformInfo> {
      return await invoke<DesktopPlatformInfo>('get_platform_info')
    },

    async getAccessToken(): Promise<string | null> {
      return await invoke<string | null>('get_access_token')
    },

    async getRefreshToken(): Promise<string | null> {
      return await invoke<string | null>('get_refresh_token')
    },

    async setAccessToken(token: string | null): Promise<boolean> {
      return await invoke<boolean>('set_access_token', { token })
    },

    async setRefreshToken(token: string | null): Promise<boolean> {
      return await invoke<boolean>('set_refresh_token', { token })
    },

    async clearTokens(): Promise<boolean> {
      return await invoke<boolean>('clear_tokens')
    },

    async openExternalUrl(url: string): Promise<void> {
      await invoke<void>('open_external_url', { url })
    },

    async authenticateOIDC(authorizationUrl: string): Promise<OidcCallbackResult> {
      return await invoke<OidcCallbackResult>('authenticate_oidc', { authorizationUrl })
    },

    fetch: tauriFetch,

    async getUpdateChannel(): Promise<DesktopUpdateChannel> {
      return await invoke<DesktopUpdateChannel>('get_update_channel')
    },

    async setUpdateChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateChannel> {
      return await invoke<DesktopUpdateChannel>('set_update_channel', { channel })
    },

    async checkForUpdates(channel?: DesktopUpdateChannel): Promise<DesktopUpdateInfo> {
      try {
        return await invoke<DesktopUpdateInfo>('check_for_updates', {
          channel: channel ?? null,
        })
      } catch (error) {
        return {
          available: false,
          channel,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    onOpenUpdatesSettings(callback: () => void): () => void {
      let disposed = false
      let unlistenFn: (() => void) | null = null

      void listen('open-updates-settings', () => {
        if (!disposed) {
          callback()
        }
      })
        .then((unlisten) => {
          if (disposed) {
            unlisten()
          } else {
            unlistenFn = unlisten
          }
        })
        .catch(() => {
          // Ignore listener registration errors in non-Tauri environments
        })

      return () => {
        disposed = true
        if (unlistenFn) {
          unlistenFn()
          unlistenFn = null
        }
      }
    },

    async downloadAndInstallUpdate(onProgress) {
      try {
        const update = await checkUpdater()
        if (!update) {
          return { success: false, error: 'No update available' }
        }
        let downloaded = 0
        let total: number | undefined
        await update.downloadAndInstall((event) => {
          if (event.event === 'Started') {
            total = event.data.contentLength
          } else if (event.event === 'Progress') {
            downloaded += event.data.chunkLength
            onProgress?.({ downloaded, total })
          }
        })
        await relaunch()
        return { success: true }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

/**
 * Register the Tauri desktop bridge at application startup when running in Tauri.
 */
export function initializeDesktopBridge(): void {
  if (isTauriRuntime()) {
    registerDesktopBridge(createTauriDesktopBridge())
  }
}
