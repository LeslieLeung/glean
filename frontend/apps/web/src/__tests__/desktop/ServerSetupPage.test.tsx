import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { authService, registerDesktopBridge, type DesktopBridge } from '@glean/api-client'
import { ServerSetupPage } from '../../components/ServerSetupPage'
import { useServerConfigStore } from '../../stores/serverConfigStore'
import { useAuthStore } from '../../stores/authStore'
import { createMockTokenResponse, createMockUser } from '../helpers/mockData'

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.url) return `${key}:${params.url}`
      if (params?.status) return `${key}:${params.status}`
      return key
    },
  }),
}))

function createMockBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  return {
    isDesktop: true,
    getApiUrl: vi.fn().mockResolvedValue(null),
    setApiUrl: vi.fn().mockResolvedValue(true),
    testServerConnection: vi.fn().mockResolvedValue({ ok: true, status: 200, version: '0.2.7' }),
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

describe('ServerSetupPage & serverConfigStore', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useAuthStore.setState(useAuthStore.getInitialState())
  })

  beforeEach(() => {
    vi.clearAllMocks()
    registerDesktopBridge(null)
    useServerConfigStore.setState({
      apiUrl: null,
      isInitialized: false,
      isConfigured: false,
      isAuthenticating: false,
      isSwitching: false,
    })
  })

  it('normalizes bare domain input, tests health, and saves server URL', async () => {
    const bridge = createMockBridge()
    registerDesktopBridge(bridge)

    render(<ServerSetupPage />)

    const input = screen.getByLabelText('config.serverUrl')
    fireEvent.change(input, { target: { value: 'glean.example.com/api/' } })

    expect(
      screen.getByText('config.normalizedPreview:https://glean.example.com')
    ).toBeInTheDocument()

    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(bridge.testServerConnection).toHaveBeenCalledWith('https://glean.example.com')
      expect(bridge.setApiUrl).toHaveBeenCalledWith('https://glean.example.com')
      expect(useServerConfigStore.getState().isConfigured).toBe(true)
      expect(useServerConfigStore.getState().apiUrl).toBe('https://glean.example.com')
    })
  })

  it('fills local server preset and rejects remote plain HTTP URLs', async () => {
    const bridge = createMockBridge()
    registerDesktopBridge(bridge)

    render(<ServerSetupPage />)

    const input = screen.getByLabelText('config.serverUrl')
    fireEvent.change(input, { target: { value: 'http://remote.example.com:8000' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(screen.getByText('config.invalidUrl')).toBeInTheDocument()
    })
    expect(bridge.testServerConnection).not.toHaveBeenCalled()

    // Click quick local preset
    fireEvent.click(screen.getByText('config.quickLocal'))
    expect((input as HTMLInputElement).value).toBe('http://localhost:8000')
  })

  it('allows saving anyway when server is temporarily unreachable', async () => {
    const bridge = createMockBridge({
      testServerConnection: vi.fn().mockResolvedValue({
        ok: false,
        errorCode: 'timeout',
        error: 'timed out',
      }),
    })
    registerDesktopBridge(bridge)

    render(<ServerSetupPage />)

    const input = screen.getByLabelText('config.serverUrl')
    fireEvent.change(input, { target: { value: 'https://glean.example.com' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(screen.getByText('config.connectionTimeout')).toBeInTheDocument()
      expect(screen.getByText('config.setup.saveAnyway')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('config.setup.saveAnyway'))

    await waitFor(() => {
      expect(bridge.setApiUrl).toHaveBeenCalledWith('https://glean.example.com')
      expect(useServerConfigStore.getState().isConfigured).toBe(true)
    })
  })

  it.each(['rejects', 'returns false'])(
    'allows retry when saving without testing %s',
    async (failure) => {
      const setApiUrl = vi.fn().mockResolvedValue(true)
      if (failure === 'rejects') {
        setApiUrl.mockRejectedValueOnce(new Error('Failed to persist configuration'))
      } else {
        setApiUrl.mockResolvedValueOnce(false)
      }
      const testServerConnection = vi.fn().mockResolvedValue({ ok: false, errorCode: 'timeout' })
      registerDesktopBridge(createMockBridge({ setApiUrl, testServerConnection }))
      render(<ServerSetupPage />)

      const input = screen.getByLabelText('config.serverUrl')
      fireEvent.change(input, { target: { value: 'https://glean.example.com' } })
      fireEvent.submit(input.closest('form')!)

      fireEvent.click(await screen.findByRole('button', { name: 'config.setup.saveAnyway' }))
      expect(await screen.findByText('config.saveFailed')).toBeInTheDocument()
      expect(input).toBeEnabled()

      const retry = screen.getByRole('button', { name: 'config.setup.saveAnyway' })
      expect(retry).toBeEnabled()
      fireEvent.click(retry)

      await waitFor(() => expect(useServerConfigStore.getState().isConfigured).toBe(true))
      expect(setApiUrl).toHaveBeenCalledTimes(2)
      expect(testServerConnection).toHaveBeenCalledOnce()
    }
  )

  it('clears tokens when switching to a different server URL', async () => {
    const bridge = createMockBridge({
      getApiUrl: vi.fn().mockResolvedValue('https://old.example.com'),
    })
    registerDesktopBridge(bridge)

    await useServerConfigStore.getState().initialize()
    expect(useServerConfigStore.getState().apiUrl).toBe('https://old.example.com')

    const result = await useServerConfigStore.getState().saveServerUrl('https://new.example.com')
    expect(result).toEqual({
      saved: true,
      changed: true,
      normalized: 'https://new.example.com',
    })
    expect(bridge.clearTokens).toHaveBeenCalled()
  })

  it('blocks switching until an in-progress login finishes saving both tokens', async () => {
    const bridge = createMockBridge({
      getApiUrl: vi.fn().mockResolvedValue('https://old.example.com'),
    })
    registerDesktopBridge(bridge)
    const config = useServerConfigStore.getState()
    await config.initialize()

    let finishLogin!: () => void
    const loginResponse = new Promise<void>((resolve) => {
      finishLogin = resolve
    })
    let finishTokenWrite!: () => void
    const tokenWrite = new Promise<boolean>((resolve) => {
      finishTokenWrite = () => resolve(true)
    })
    vi.mocked(bridge.setRefreshToken).mockReturnValueOnce(tokenWrite)
    vi.spyOn(authService, 'login').mockImplementation(async () => {
      await loginResponse
      return { user: createMockUser(), tokens: createMockTokenResponse() }
    })

    const login = useAuthStore.getState().login('test@example.com', 'password')
    const newUrl = 'https://new.example.com'
    expect(await config.saveServerUrl(newUrl)).toMatchObject({ saved: false })
    finishLogin()
    await waitFor(() => expect(bridge.setRefreshToken).toHaveBeenCalled())
    expect(await config.saveServerUrl(newUrl)).toMatchObject({ saved: false })
    expect(bridge.setApiUrl).not.toHaveBeenCalled()
    expect(bridge.clearTokens).not.toHaveBeenCalled()

    finishTokenWrite()
    await login
    expect(await config.saveServerUrl(newUrl)).toMatchObject({ saved: true, changed: true })
    expect(bridge.clearTokens).toHaveBeenCalledBefore(vi.mocked(bridge.setApiUrl))
  })

  it('keeps the configured server if the old credentials cannot be cleared', async () => {
    const bridge = createMockBridge({
      getApiUrl: vi.fn().mockResolvedValue('https://old.example.com'),
      clearTokens: vi.fn().mockResolvedValue(false),
    })
    registerDesktopBridge(bridge)
    const config = useServerConfigStore.getState()
    await config.initialize()

    await expect(config.saveServerUrl('https://new.example.com')).rejects.toThrow(
      'Failed to clear desktop tokens'
    )
    expect(bridge.setApiUrl).not.toHaveBeenCalled()
    expect(useServerConfigStore.getState().apiUrl).toBe('https://old.example.com')
    expect(useServerConfigStore.getState().isSwitching).toBe(false)
  })
})
