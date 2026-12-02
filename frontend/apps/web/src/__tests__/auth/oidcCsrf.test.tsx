import '@testing-library/jest-dom/vitest'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { authService, registerDesktopBridge, type DesktopBridge } from '@glean/api-client'
import { OIDCLoginButton } from '@/components/auth/OIDCLoginButton'
import AuthCallbackPage from '@/pages/AuthCallbackPage'
import { useServerConfigStore } from '@/stores/serverConfigStore'

const { setUserMock } = vi.hoisted(() => ({
  setUserMock: vi.fn(),
}))

vi.mock('@glean/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@glean/api-client')>()
  return {
    ...actual,
    authService: {
      getAuthProviders: vi.fn().mockResolvedValue({ oidc_enabled: true }),
      getOIDCAuthUrl: vi.fn(),
      handleOIDCCallback: vi.fn(),
      saveTokens: vi.fn(),
    },
  }
})

function registerMockOidcBridge(authenticateOIDC: NonNullable<DesktopBridge['authenticateOIDC']>) {
  registerDesktopBridge({
    isDesktop: true,
    getApiUrl: vi.fn().mockResolvedValue('https://glean.example.com'),
    setApiUrl: vi.fn().mockResolvedValue(true),
    testServerConnection: vi.fn().mockResolvedValue({ ok: true }),
    getPlatform: vi.fn().mockResolvedValue({
      platform: 'linux',
      arch: 'x86_64',
      version: '0.3.1-alpha.7',
      name: 'Glean',
    }),
    getAccessToken: vi.fn().mockResolvedValue(null),
    getRefreshToken: vi.fn().mockResolvedValue(null),
    setAccessToken: vi.fn().mockResolvedValue(true),
    setRefreshToken: vi.fn().mockResolvedValue(true),
    clearTokens: vi.fn().mockResolvedValue(true),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    authenticateOIDC,
  })
}

vi.mock('@/stores/authStore', () => ({
  useAuthStore: () => ({
    setUser: setUserMock,
  }),
}))

describe('OIDC client CSRF & redirect validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    registerDesktopBridge(null)
  })

  afterEach(() => {
    cleanup()
    useServerConfigStore.setState({ apiUrl: null })
    registerDesktopBridge(null)
  })

  it('reloads OIDC availability when the desktop server changes', async () => {
    useServerConfigStore.setState({ apiUrl: 'https://first.example.com' })
    vi.mocked(authService.getAuthProviders)
      .mockResolvedValueOnce({ oidc_enabled: false })
      .mockResolvedValueOnce({ oidc_enabled: true })
      .mockResolvedValueOnce({ oidc_enabled: false })

    await act(async () => {
      render(<OIDCLoginButton />)
    })
    expect(screen.queryByRole('button')).toBeNull()

    act(() => useServerConfigStore.setState({ apiUrl: 'https://second.example.com' }))
    expect(await screen.findByRole('button')).toBeInTheDocument()

    act(() => useServerConfigStore.setState({ apiUrl: 'https://first.example.com' }))
    expect(screen.queryByRole('button')).toBeNull()
    expect(authService.getAuthProviders).toHaveBeenCalledTimes(3)
  })

  it('stores OIDC state in sessionStorage and blocks unsafe authorization_url schemes', async () => {
    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url: 'javascript:alert(1)',
      state: 'state-bad',
    })

    render(<OIDCLoginButton />)
    fireEvent.click(await screen.findByRole('button'))

    await waitFor(() => {
      expect(screen.getByText('Invalid OIDC authorization URL')).toBeInTheDocument()
    })
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
  })

  it('saves oidc_state in sessionStorage before redirecting to a valid IdP URL', async () => {
    const locationMock = { href: 'http://localhost/login' }
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationMock,
    })

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url: 'https://idp.example.com/authorize?state=state-ok',
      state: 'state-ok',
    })

    render(<OIDCLoginButton />)
    fireEvent.click(await screen.findByRole('button'))

    await waitFor(() => {
      expect(sessionStorage.getItem('oidc_state')).toBe('state-ok')
      expect(locationMock.href).toBe('https://idp.example.com/authorize?state=state-ok')
    })
  })

  it('rejects callback when sessionStorage state is missing or mismatched', async () => {
    sessionStorage.setItem('oidc_state', 'expected-state')

    render(
      <MemoryRouter initialEntries={['/auth/callback?code=abc&state=forged-state']}>
        <Routes>
          <Route path="/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/login" element={<div>Login</div>} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('Invalid or missing OIDC session state')).toBeInTheDocument()
    })
    expect(authService.handleOIDCCallback).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
  })

  it('completes OIDC sign-in through Electron authenticateOIDC without mutating window.location', async () => {
    const locationMock = { href: 'file:///app/dist/index.html#/login' }
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationMock,
    })

    const authenticateOIDCMock = vi.fn().mockResolvedValue({
      code: 'auth-code-123',
      state: 'state-electron',
    })
    registerMockOidcBridge(authenticateOIDCMock)

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url:
        'https://idp.example.com/authorize?state=state-electron&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback',
      state: 'state-electron',
      state_binding: 'desktop-binding-secret',
    })
    const fakeUser = { id: 'user-1', email: 'oidc@example.com' }
    const fakeTokens = { access_token: 'acc-1', refresh_token: 'ref-1' }
    vi.mocked(authService.handleOIDCCallback).mockResolvedValueOnce({
      user: fakeUser as never,
      tokens: fakeTokens as never,
    })

    render(<OIDCLoginButton />)
    fireEvent.click(await screen.findByRole('button'))

    await waitFor(() => {
      expect(authenticateOIDCMock).toHaveBeenCalledWith(
        'https://idp.example.com/authorize?state=state-electron&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback'
      )
      expect(authService.handleOIDCCallback).toHaveBeenCalledWith(
        'auth-code-123',
        'state-electron',
        'desktop-binding-secret'
      )
      expect(authService.saveTokens).toHaveBeenCalledWith(fakeTokens)
      expect(setUserMock).toHaveBeenCalledWith(fakeUser)
    })
    expect(locationMock.href).toBe('file:///app/dist/index.html#/login')
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
    expect(sessionStorage.getItem('oidc_state_binding')).toBeNull()
  })

  it('stores and clears oidc_state_binding across web redirect and callback', async () => {
    const locationMock = { href: 'http://localhost/login' }
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationMock,
    })

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url: 'https://idp.example.com/authorize?state=state-web',
      state: 'state-web',
      state_binding: 'web-binding-secret',
    })

    const { unmount } = render(<OIDCLoginButton />)
    fireEvent.click(await screen.findByRole('button'))

    await waitFor(() => {
      expect(sessionStorage.getItem('oidc_state')).toBe('state-web')
      expect(sessionStorage.getItem('oidc_state_binding')).toBe('web-binding-secret')
      expect(locationMock.href).toBe('https://idp.example.com/authorize?state=state-web')
    })
    unmount()

    const fakeUser = { id: 'user-web', email: 'web@example.com' }
    const fakeTokens = { access_token: 'acc-web', refresh_token: 'ref-web' }
    vi.mocked(authService.handleOIDCCallback).mockResolvedValueOnce({
      user: fakeUser as never,
      tokens: fakeTokens as never,
    })

    render(
      <MemoryRouter initialEntries={['/auth/callback?code=web-code&state=state-web']}>
        <Routes>
          <Route path="/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/" element={<div>Home</div>} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(authService.handleOIDCCallback).toHaveBeenCalledWith(
        'web-code',
        'state-web',
        'web-binding-secret'
      )
      expect(screen.getByText('Home')).toBeInTheDocument()
    })
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
    expect(sessionStorage.getItem('oidc_state_binding')).toBeNull()
  })

  it('resets loading without showing an error when desktop OIDC window is cancelled', async () => {
    const authenticateOIDCMock = vi.fn().mockResolvedValue({ cancelled: true })
    registerMockOidcBridge(authenticateOIDCMock)

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url:
        'https://idp.example.com/authorize?state=state-cancel&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback',
      state: 'state-cancel',
    })

    render(<OIDCLoginButton />)
    const button = await screen.findByRole('button')
    fireEvent.click(button)

    await waitFor(() => {
      expect(authenticateOIDCMock).toHaveBeenCalledTimes(1)
      expect(button).not.toBeDisabled()
    })
    expect(authService.handleOIDCCallback).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
  })

  it('rejects mismatched state returned by desktop authenticateOIDC', async () => {
    registerMockOidcBridge(
      vi.fn().mockResolvedValue({
        code: 'auth-code-123',
        state: 'forged-state',
      })
    )

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url:
        'https://idp.example.com/authorize?state=expected-state&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback',
      state: 'expected-state',
    })

    render(<OIDCLoginButton />)
    fireEvent.click(await screen.findByRole('button'))

    await waitFor(() => {
      expect(screen.getByText('Invalid or missing OIDC session state')).toBeInTheDocument()
    })
    expect(authService.handleOIDCCallback).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
  })

  it('surfaces OIDC provider error descriptions returned by desktop authenticateOIDC', async () => {
    registerMockOidcBridge(
      vi.fn().mockResolvedValue({
        error: 'access_denied',
        errorDescription: 'User denied',
      })
    )

    vi.mocked(authService.getOIDCAuthUrl).mockResolvedValueOnce({
      authorization_url:
        'https://idp.example.com/authorize?state=err-state&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback',
      state: 'err-state',
    })

    render(<OIDCLoginButton />)
    const button = await screen.findByRole('button')
    fireEvent.click(button)

    await waitFor(() => {
      expect(screen.getByText('User denied')).toBeInTheDocument()
      expect(button).not.toBeDisabled()
    })
    expect(authService.handleOIDCCallback).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('oidc_state')).toBeNull()
  })
})
