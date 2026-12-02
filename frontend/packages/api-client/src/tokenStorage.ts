import { getDesktopBridge } from './desktop'

/**
 * Token storage abstraction for cross-platform token persistence.
 *
 * Uses the registered desktop bridge (e.g. Tauri secure storage) when running
 * inside the desktop shell, and falls back to browser localStorage on the web.
 */
class TokenStorage {
  /**
   * Get access token from storage.
   */
  async getAccessToken(): Promise<string | null> {
    const bridge = getDesktopBridge()
    if (bridge) {
      return await bridge.getAccessToken()
    }
    return localStorage.getItem('access_token')
  }

  /**
   * Get refresh token from storage.
   */
  async getRefreshToken(): Promise<string | null> {
    const bridge = getDesktopBridge()
    if (bridge) {
      return await bridge.getRefreshToken()
    }
    return localStorage.getItem('refresh_token')
  }

  /**
   * Save access token to storage.
   */
  async setAccessToken(token: string | null): Promise<void> {
    const bridge = getDesktopBridge()
    if (bridge) {
      await bridge.setAccessToken(token)
      return
    }
    if (token === null) {
      localStorage.removeItem('access_token')
    } else {
      localStorage.setItem('access_token', token)
    }
  }

  /**
   * Save refresh token to storage.
   */
  async setRefreshToken(token: string | null): Promise<void> {
    const bridge = getDesktopBridge()
    if (bridge) {
      await bridge.setRefreshToken(token)
      return
    }
    if (token === null) {
      localStorage.removeItem('refresh_token')
    } else {
      localStorage.setItem('refresh_token', token)
    }
  }

  /**
   * Clear all tokens from storage.
   */
  async clearTokens(): Promise<void> {
    const bridge = getDesktopBridge()
    if (bridge) {
      if (!(await bridge.clearTokens())) throw new Error('Failed to clear desktop tokens')
      return
    }
    localStorage.removeItem('access_token')
    localStorage.removeItem('refresh_token')
  }

  /**
   * Check if user is authenticated (has access token).
   */
  async isAuthenticated(): Promise<boolean> {
    const token = await this.getAccessToken()
    return !!token
  }
}

export const tokenStorage = new TokenStorage()
