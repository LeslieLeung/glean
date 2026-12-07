import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  registerDesktopBridge,
  type DesktopBridge,
  type DesktopUpdateChannel,
  type DesktopUpdateInfo,
} from '@glean/api-client'
import { UpdatesTab } from '../../components/tabs/UpdatesTab'
import SettingsPage from '../../pages/SettingsPage'
import { useAuthStore } from '../../stores/authStore'
import { useDesktopUpdateStore } from '../../stores/desktopUpdateStore'
import { createMockUser } from '../helpers/mockData'

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => {
      if (!params) return key
      return Object.entries(params).reduce((acc, [k, v]) => `${acc} ${k}=${v}`, key)
    },
    i18n: { resolvedLanguage: 'en' },
  }),
}))

function createMockBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  let savedChannel: DesktopUpdateChannel = 'stable'
  return {
    isDesktop: true,
    getApiUrl: vi.fn().mockResolvedValue('https://glean.example.com'),
    setApiUrl: vi.fn().mockResolvedValue(true),
    testServerConnection: vi.fn().mockResolvedValue({ ok: true, status: 200, version: '0.3.1' }),
    getPlatform: vi.fn().mockResolvedValue({
      platform: 'darwin',
      arch: 'aarch64',
      version: '0.3.1',
      name: 'Glean',
    }),
    getAccessToken: vi.fn().mockResolvedValue(null),
    getRefreshToken: vi.fn().mockResolvedValue(null),
    setAccessToken: vi.fn().mockResolvedValue(true),
    setRefreshToken: vi.fn().mockResolvedValue(true),
    clearTokens: vi.fn().mockResolvedValue(true),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    getUpdateChannel: vi.fn(async () => savedChannel),
    setUpdateChannel: vi.fn(async (channel: DesktopUpdateChannel) => {
      savedChannel = channel
      return channel
    }),
    checkForUpdates: vi.fn(async (channel?: DesktopUpdateChannel) => ({
      available: false,
      channel: channel ?? savedChannel,
      currentVersion: '0.3.1',
    })),
    downloadAndInstallUpdate: vi.fn().mockResolvedValue({ success: true }),
    onOpenUpdatesSettings: vi.fn(() => () => {}),
    ...overrides,
  }
}

describe('UpdatesTab & SettingsPage Tauri desktop updates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registerDesktopBridge(null)
    useDesktopUpdateStore.getState().reset()
    useAuthStore.getState().setUser(createMockUser())
  })

  afterEach(() => {
    cleanup()
    registerDesktopBridge(null)
    useDesktopUpdateStore.getState().reset()
    useAuthStore.getState().setUser(null)
  })

  it('hides Updates section in web mode and displays it in Tauri desktop mode', async () => {
    const queryClient = new QueryClient()
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/settings']}>
          <SettingsPage />
        </MemoryRouter>
      </QueryClientProvider>
    )

    expect(screen.queryByRole('link', { name: /tabs.updates/ })).toBeNull()
    unmount()

    const bridge = createMockBridge()
    registerDesktopBridge(bridge)

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/settings']}>
          <SettingsPage />
        </MemoryRouter>
      </QueryClientProvider>
    )

    const updatesLink = screen.getByRole('link', { name: /tabs.updates/ })
    expect(updatesLink).toBeInTheDocument()
    fireEvent.click(updatesLink)

    await waitFor(() => {
      expect(screen.getByText('v0.3.1')).toBeInTheDocument()
    })
  })

  it('defaults to stable channel and persists switching to alpha/beta channel', async () => {
    const bridge = createMockBridge()
    registerDesktopBridge(bridge)

    render(<UpdatesTab />)

    await waitFor(() => {
      expect(bridge.getUpdateChannel).toHaveBeenCalledTimes(1)
    })

    const stableRadio = screen.getByRole('radio', { name: /updates.channels.stable.title/ })
    const prereleaseRadio = screen.getByRole('radio', { name: /updates.channels.prerelease.title/ })

    expect(stableRadio).toHaveAttribute('aria-checked', 'true')
    expect(prereleaseRadio).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(prereleaseRadio)

    await waitFor(() => {
      expect(bridge.setUpdateChannel).toHaveBeenCalledWith('prerelease')
      expect(prereleaseRadio).toHaveAttribute('aria-checked', 'true')
      expect(stableRadio).toHaveAttribute('aria-checked', 'false')
    })
  })

  it('checks for updates on selected channel and opens platform installer download URL', async () => {
    const updatePayload: DesktopUpdateInfo = {
      available: true,
      channel: 'prerelease',
      currentVersion: '0.3.1',
      version: '0.3.2-beta.1',
      isPrerelease: true,
      date: '2026-12-07T09:00:00Z',
      body: 'Added desktop update checker',
      releaseUrl: 'https://github.com/LeslieLeung/glean/releases/tag/v0.3.2-beta.1',
      downloadUrl:
        'https://github.com/LeslieLeung/glean/releases/download/v0.3.2-beta.1/Glean_0.3.2-beta.1_universal.dmg',
      canAutoInstall: false,
    }

    const bridge = createMockBridge({
      getUpdateChannel: vi.fn().mockResolvedValue('prerelease'),
      checkForUpdates: vi.fn().mockResolvedValue(updatePayload),
    })
    registerDesktopBridge(bridge)

    render(<UpdatesTab />)
    await waitFor(() => expect(bridge.getUpdateChannel).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /updates.actions.checkForUpdates/ }))

    await waitFor(() => {
      expect(bridge.checkForUpdates).toHaveBeenCalledWith('prerelease')
      expect(screen.getByText(/updates.status.availableTitle/)).toBeInTheDocument()
      expect(screen.getByText('Added desktop update checker')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /updates.actions.download/ }))
    await waitFor(() => {
      expect(bridge.openExternalUrl).toHaveBeenCalledWith(updatePayload.downloadUrl)
    })
  })

  it('uses in-app downloadAndInstallUpdate with progress when canAutoInstall is enabled', async () => {
    let finishDownload!: () => void
    const bridge = createMockBridge({
      checkForUpdates: vi.fn().mockResolvedValue({
        available: true,
        channel: 'stable',
        currentVersion: '0.3.1',
        version: '0.3.2',
        isPrerelease: false,
        canAutoInstall: true,
        releaseUrl: 'https://github.com/LeslieLeung/glean/releases/tag/v0.3.2',
      }),
      downloadAndInstallUpdate: vi.fn(
        (onProgress?: (progress: { downloaded: number; total?: number }) => void) =>
          new Promise<{ success: boolean; error?: string }>((resolve) => {
            onProgress?.({ downloaded: 50 * 1024 * 1024, total: 100 * 1024 * 1024 })
            finishDownload = () => resolve({ success: true })
          })
      ),
    })
    registerDesktopBridge(bridge)

    render(<UpdatesTab />)
    await waitFor(() => expect(bridge.getUpdateChannel).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /updates.actions.checkForUpdates/ }))

    const installButton = await screen.findByRole('button', {
      name: /updates.actions.downloadAndInstall/,
    })
    fireEvent.click(installButton)

    await waitFor(() => {
      expect(screen.getByText('50%')).toBeInTheDocument()
      expect(screen.getByRole('radio', { name: /updates.channels.stable.title/ })).toBeDisabled()
    })

    finishDownload()
  })

  it('renders up-to-date and error states cleanly', async () => {
    const checkForUpdates = vi
      .fn()
      .mockResolvedValueOnce({
        available: false,
        channel: 'stable',
        currentVersion: '0.3.1',
      })
      .mockResolvedValueOnce({
        available: false,
        channel: 'stable',
        currentVersion: '0.3.1',
        error: 'GitHub rate limit exceeded',
      })

    const bridge = createMockBridge({ checkForUpdates })
    registerDesktopBridge(bridge)

    render(<UpdatesTab />)
    await waitFor(() => expect(bridge.getUpdateChannel).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /updates.actions.checkForUpdates/ }))
    expect(await screen.findByText('updates.status.upToDateTitle')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /updates.actions.checkForUpdates/ }))
    expect(await screen.findByText('updates.status.errorTitle')).toBeInTheDocument()
    expect(screen.getByText('GitHub rate limit exceeded')).toBeInTheDocument()
  })
})
