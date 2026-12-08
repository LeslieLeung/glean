/**
 * Platform-agnostic desktop runtime bridge and URL security helpers.
 *
 * The web app registers the concrete Tauri implementation at startup so that
 * `@glean/api-client` stays free of desktop-runtime SDK dependencies.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export interface DesktopPlatformInfo {
  platform: string
  arch: string
  version: string
  name: string
}

export interface ServerHealthResult {
  ok: boolean
  status?: number
  version?: string
  error?: string
  errorCode?: 'invalid_url' | 'network' | 'timeout' | 'http_error' | 'invalid_response'
}

export interface OidcCallbackResult {
  code?: string
  state?: string
  error?: string
  errorDescription?: string
  cancelled?: boolean
}

export type DesktopUpdateChannel = 'stable' | 'prerelease'

export interface DesktopUpdateInfo {
  available: boolean
  channel?: DesktopUpdateChannel
  currentVersion?: string
  version?: string
  isPrerelease?: boolean
  date?: string
  body?: string | null
  releaseUrl?: string
  downloadUrl?: string
  canAutoInstall?: boolean
  isDev?: boolean
  error?: string
}

export type DesktopFetchFn = typeof fetch

export interface DesktopBridge {
  /** Whether the runtime is a desktop shell (e.g. Tauri) */
  readonly isDesktop: true

  /** Configured backend server URL, or null when not yet set up */
  getApiUrl(): Promise<string | null>

  /** Persist a validated backend server URL */
  setApiUrl(url: string): Promise<boolean>

  /** Check whether a remote/local Glean server is reachable via /api/health */
  testServerConnection(url: string): Promise<ServerHealthResult>

  /** Host OS / arch / app version metadata */
  getPlatform(): Promise<DesktopPlatformInfo>

  /** Secure token storage */
  getAccessToken(): Promise<string | null>
  getRefreshToken(): Promise<string | null>
  setAccessToken(token: string | null): Promise<boolean>
  setRefreshToken(token: string | null): Promise<boolean>
  clearTokens(): Promise<boolean>

  /** Open an external HTTP(S) URL in the OS default browser */
  openExternalUrl(url: string): Promise<void>

  /** Run OIDC authentication in an isolated, IPC-free desktop window */
  authenticateOIDC?(authorizationUrl: string): Promise<OidcCallbackResult>

  /** Optional native fetch implementation (bypasses WebView CORS in Tauri) */
  fetch?: DesktopFetchFn

  /** Optional auto-updater hooks */
  getUpdateChannel?: () => Promise<DesktopUpdateChannel>
  setUpdateChannel?: (channel: DesktopUpdateChannel) => Promise<DesktopUpdateChannel>
  checkForUpdates?: (channel?: DesktopUpdateChannel) => Promise<DesktopUpdateInfo>
  downloadAndInstallUpdate?: (
    onProgress?: (progress: { downloaded: number; total?: number }) => void
  ) => Promise<{ success: boolean; error?: string }>
  onOpenUpdatesSettings?: (callback: () => void) => () => void
}

let activeBridge: DesktopBridge | null = null

export function registerDesktopBridge(bridge: DesktopBridge | null): void {
  activeBridge = bridge
}

export function getDesktopBridge(): DesktopBridge | null {
  return activeBridge
}

export function isDesktopApp(): boolean {
  return activeBridge !== null && activeBridge.isDesktop
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return LOOPBACK_HOSTS.has(normalized)
}

/**
 * Normalize user-entered backend server URL.
 *
 * - Trims surrounding whitespace
 * - Prepends `http://` for loopback addresses or `https://` for remote hosts if protocol is omitted
 * - Strips trailing slashes and a trailing `/api` segment so callers always append `/api/...` cleanly
 */
export function normalizeApiUrl(rawInput: string): string {
  const trimmed = rawInput.trim()
  if (!trimmed) return ''

  let candidate = trimmed
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(candidate)) {
    const hostPart = candidate.split('/')[0] ?? ''
    const bareHost = hostPart.startsWith('[')
      ? hostPart.slice(0, hostPart.indexOf(']') + 1)
      : (hostPart.split(':')[0] ?? '')
    const scheme = isLoopbackHost(bareHost) ? 'http://' : 'https://'
    candidate = `${scheme}${candidate}`
  }

  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return trimmed
    }

    let pathname = parsed.pathname.replace(/\/+$/, '')
    if (pathname.toLowerCase() === '/api') {
      pathname = ''
    }

    return `${parsed.origin}${pathname}`
  } catch {
    return trimmed
  }
}

/**
 * Validate a backend API URL.
 * Requires HTTPS for remote servers and permits HTTP strictly for loopback hosts.
 */
export function isAllowedApiUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false
  try {
    const parsed = new URL(url.trim())
    if (parsed.username || parsed.password) {
      return false
    }
    if (parsed.protocol === 'https:') {
      return true
    }
    if (parsed.protocol === 'http:') {
      return isLoopbackHost(parsed.hostname)
    }
    return false
  } catch {
    return false
  }
}

/**
 * Validate external URLs opened in the user's default browser.
 */
export function isSafeExternalUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
