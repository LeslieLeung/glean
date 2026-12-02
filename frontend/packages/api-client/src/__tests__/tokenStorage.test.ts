import { describe, it, expect, vi, beforeEach } from 'vitest'
import { registerDesktopBridge, type DesktopBridge } from '../desktop'

function createMockBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  return {
    isDesktop: true,
    getApiUrl: vi.fn().mockResolvedValue('http://localhost:8000'),
    setApiUrl: vi.fn().mockResolvedValue(true),
    testServerConnection: vi.fn().mockResolvedValue({ ok: true, version: '0.2.7' }),
    getPlatform: vi.fn().mockResolvedValue({
      platform: 'linux',
      arch: 'x86_64',
      version: '0.2.7',
      name: 'Glean',
    }),
    getAccessToken: vi.fn().mockResolvedValue(null),
    getRefreshToken: vi.fn().mockResolvedValue(null),
    setAccessToken: vi.fn().mockResolvedValue(true),
    setRefreshToken: vi.fn().mockResolvedValue(true),
    clearTokens: vi.fn().mockResolvedValue(true),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

describe('tokenStorage', () => {
  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
    registerDesktopBridge(null)
  })

  describe('web mode (no desktop bridge)', () => {
    it('should detect web mode when desktop bridge is not registered', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      expect(await tokenStorage.getAccessToken()).toBeNull()
    })

    it('should store and retrieve access token', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setAccessToken('test-access-token')
      expect(await tokenStorage.getAccessToken()).toBe('test-access-token')
      expect(localStorage.getItem('access_token')).toBe('test-access-token')
    })

    it('should store and retrieve refresh token', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setRefreshToken('test-refresh-token')
      expect(await tokenStorage.getRefreshToken()).toBe('test-refresh-token')
      expect(localStorage.getItem('refresh_token')).toBe('test-refresh-token')
    })

    it('should remove access token when set to null', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setAccessToken('test-token')
      expect(await tokenStorage.getAccessToken()).toBe('test-token')

      await tokenStorage.setAccessToken(null)
      expect(await tokenStorage.getAccessToken()).toBeNull()
      expect(localStorage.getItem('access_token')).toBeNull()
    })

    it('should remove refresh token when set to null', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setRefreshToken('test-token')
      await tokenStorage.setRefreshToken(null)
      expect(await tokenStorage.getRefreshToken()).toBeNull()
    })

    it('should clear all tokens', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setAccessToken('access')
      await tokenStorage.setRefreshToken('refresh')

      await tokenStorage.clearTokens()

      expect(await tokenStorage.getAccessToken()).toBeNull()
      expect(await tokenStorage.getRefreshToken()).toBeNull()
    })

    it('should report authenticated when access token exists', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setAccessToken('some-token')
      expect(await tokenStorage.isAuthenticated()).toBe(true)
    })

    it('should report not authenticated when no access token', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      expect(await tokenStorage.isAuthenticated()).toBe(false)
    })

    it('should report not authenticated after clearing tokens', async () => {
      const { tokenStorage } = await import('../tokenStorage')
      await tokenStorage.setAccessToken('token')
      await tokenStorage.clearTokens()
      expect(await tokenStorage.isAuthenticated()).toBe(false)
    })
  })

  describe('desktop mode (Tauri bridge)', () => {
    it('should use desktop bridge when registered', async () => {
      const mockBridge = createMockBridge({
        getAccessToken: vi.fn().mockResolvedValue('desktop-access'),
        getRefreshToken: vi.fn().mockResolvedValue('desktop-refresh'),
      })

      const { registerDesktopBridge: register } = await import('../desktop')
      const { tokenStorage } = await import('../tokenStorage')
      register(mockBridge)

      expect(await tokenStorage.getAccessToken()).toBe('desktop-access')
      expect(await tokenStorage.getRefreshToken()).toBe('desktop-refresh')
      expect(mockBridge.getAccessToken).toHaveBeenCalled()
    })

    it('should delegate clearTokens to desktop bridge', async () => {
      const mockBridge = createMockBridge()

      const { registerDesktopBridge: register } = await import('../desktop')
      const { tokenStorage } = await import('../tokenStorage')
      register(mockBridge)

      await tokenStorage.clearTokens()
      expect(mockBridge.clearTokens).toHaveBeenCalled()
    })
  })
})
