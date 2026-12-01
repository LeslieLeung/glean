import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { registerDesktopBridge, type DesktopBridge } from '@glean/api-client'
import { ApiConfigDialog } from '@/components/ApiConfigDialog'

const stableT = (key: string, params?: Record<string, unknown>) =>
  params?.status ? `${key}:${String(params.status)}` : key

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({ t: stableT }),
}))

describe('ApiConfigDialog desktop native probe', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    registerDesktopBridge(null)
    globalThis.fetch = vi.fn()
  })

  afterEach(() => {
    cleanup()
    registerDesktopBridge(null)
    globalThis.fetch = originalFetch
  })

  function openDialogWithDesktopBridge(
    testServerConnection: DesktopBridge['testServerConnection']
  ) {
    const bridge: DesktopBridge = {
      isDesktop: true,
      getApiUrl: vi.fn().mockResolvedValue('http://localhost:8000'),
      setApiUrl: vi.fn().mockResolvedValue(true),
      testServerConnection,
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
    }
    registerDesktopBridge(bridge)

    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/login']}>
          <ApiConfigDialog>
            <button type="button">Configure</button>
          </ApiConfigDialog>
        </MemoryRouter>
      </QueryClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Configure' }))
  }

  it('probes an unsaved HTTPS origin via desktop bridge instead of renderer fetch', async () => {
    const testServerConnection = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      version: '0.3.1-alpha.7',
    })
    openDialogWithDesktopBridge(testServerConnection)

    const input = await screen.findByLabelText('config.serverUrl')
    await waitFor(() => expect(input).toHaveValue('http://localhost:8000'))

    fireEvent.change(input, { target: { value: 'https://new-backend.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'config.testConnection' }))

    await waitFor(() => {
      expect(testServerConnection).toHaveBeenCalledWith('https://new-backend.example.com')
      expect(screen.getByText(/config\.connectionSuccess/)).toBeInTheDocument()
      expect(screen.getByText(/v0\.3\.1-alpha\.7/)).toBeInTheDocument()
    })
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('displays server HTTP, invalid response, and network errors from desktop probe', async () => {
    const testServerConnection = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, errorCode: 'http_error' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'invalid_response' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'network' })

    openDialogWithDesktopBridge(testServerConnection)
    const input = await screen.findByLabelText('config.serverUrl')
    await waitFor(() => expect(input).toHaveValue('http://localhost:8000'))
    fireEvent.change(input, { target: { value: 'https://glean.example.com' } })

    const testBtn = screen.getByRole('button', { name: 'config.testConnection' })

    fireEvent.click(testBtn)
    await waitFor(() => expect(screen.getByText('config.serverError:503')).toBeInTheDocument())

    fireEvent.click(testBtn)
    await waitFor(() => expect(screen.getByText('config.invalidResponse')).toBeInTheDocument())

    fireEvent.click(testBtn)
    await waitFor(() => expect(screen.getByText('config.connectionFailed')).toBeInTheDocument())

    expect(globalThis.fetch).not.toHaveBeenCalled()
  })
})
