import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  registerDesktopBridge,
  type DesktopBridge,
  type DesktopUpdateChannel,
  type DesktopUpdateInfo,
} from '@glean/api-client'
import { DesktopUpdatesHost } from '../../components/DesktopUpdatesHost'
import { UpdatesTab } from '../../components/tabs/UpdatesTab'
import SettingsPage from '../../pages/SettingsPage'
import { useAuthStore } from '../../stores/authStore'
import { useDesktopUpdateStore } from '../../stores/desktopUpdateStore'
import { useServerConfigStore } from '../../stores/serverConfigStore'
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

  it('serializes update checks triggered while a channel change is pending', async () => {
    let resolveSwitch!: (channel: DesktopUpdateChannel) => void
    const setUpdateChannel = vi.fn(
      () =>
        new Promise<DesktopUpdateChannel>((resolve) => {
          resolveSwitch = resolve
        })
    )
    const checkForUpdates = vi.fn(async (channel?: DesktopUpdateChannel) => ({
      available: true,
      channel: channel ?? 'stable',
      currentVersion: '0.3.1',
      version: '0.3.2-alpha.1',
      isPrerelease: true,
    }))

    const bridge = createMockBridge({
      setUpdateChannel,
      checkForUpdates,
    })
    registerDesktopBridge(bridge)

    render(<UpdatesTab />)
    await waitFor(() => expect(bridge.getUpdateChannel).toHaveBeenCalled())

    const stableRadio = screen.getByRole('radio', { name: /updates.channels.stable.title/ })
    const prereleaseRadio = screen.getByRole('radio', { name: /updates.channels.prerelease.title/ })
    const checkButton = screen.getByRole('button', { name: /updates.actions.checkForUpdates/ })

    // Start switching channel (kept pending)
    fireEvent.click(prereleaseRadio)

    await waitFor(() => {
      expect(useDesktopUpdateStore.getState().isSwitchingChannel).toBe(true)
      expect(stableRadio).toBeDisabled()
      expect(prereleaseRadio).toBeDisabled()
      expect(checkButton).toBeDisabled()
    })

    // Trigger checkForUpdates while switch is pending (e.g. from native app menu)
    const pendingCheckPromise = useDesktopUpdateStore.getState().checkForUpdates()
    expect(checkForUpdates).not.toHaveBeenCalled()

    // Complete channel switch
    resolveSwitch('prerelease')
    await pendingCheckPromise

    await waitFor(() => {
      expect(useDesktopUpdateStore.getState().isSwitchingChannel).toBe(false)
      expect(useDesktopUpdateStore.getState().channel).toBe('prerelease')
      expect(checkForUpdates).toHaveBeenCalledTimes(1)
      expect(checkForUpdates).toHaveBeenCalledWith('prerelease')
      expect(stableRadio).not.toBeDisabled()
      expect(prereleaseRadio).toHaveAttribute('aria-checked', 'true')
    })
  })

  it('clears switching state and does not run a queued check if channel switch fails', async () => {
    let rejectSwitch!: (err: Error) => void
    const setUpdateChannel = vi.fn(
      () =>
        new Promise<DesktopUpdateChannel>((_resolve, reject) => {
          rejectSwitch = reject
        })
    )
    const checkForUpdates = vi.fn()

    const bridge = createMockBridge({
      setUpdateChannel,
      checkForUpdates,
    })
    registerDesktopBridge(bridge)

    await useDesktopUpdateStore.getState().initialize()

    const switchPromise = useDesktopUpdateStore.getState().setChannel('prerelease')
    const queuedCheckPromise = useDesktopUpdateStore.getState().checkForUpdates()

    rejectSwitch(new Error('Disk write failed'))
    await Promise.all([switchPromise, queuedCheckPromise])

    expect(useDesktopUpdateStore.getState().isSwitchingChannel).toBe(false)
    expect(useDesktopUpdateStore.getState().channel).toBe('stable')
    expect(useDesktopUpdateStore.getState().status).toBe('error')
    expect(useDesktopUpdateStore.getState().error).toBe('Disk write failed')
    expect(checkForUpdates).not.toHaveBeenCalled()
  })

  it('opens an unauthenticated update dialog when native menu fires during login or server setup', async () => {
    let triggerNativeMenu: (() => void) | null = null
    const bridge = createMockBridge({
      onOpenUpdatesSettings: vi.fn((cb) => {
        triggerNativeMenu = cb
        return () => {
          triggerNativeMenu = null
        }
      }),
      checkForUpdates: vi.fn().mockResolvedValue({
        available: true,
        channel: 'stable',
        currentVersion: '0.3.1',
        version: '0.3.2',
        isPrerelease: false,
      }),
    })
    registerDesktopBridge(bridge)
    useAuthStore.setState({ user: null, isAuthenticated: false })
    useServerConfigStore.setState({ isConfigured: false, isInitialized: true, apiUrl: null })

    render(
      <MemoryRouter initialEntries={['/login']}>
        <DesktopUpdatesHost />
      </MemoryRouter>
    )

    await waitFor(() => expect(bridge.onOpenUpdatesSettings).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog')).toBeNull()

    act(() => {
      triggerNativeMenu?.()
    })

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await waitFor(() => {
      expect(bridge.checkForUpdates).toHaveBeenCalledWith('stable')
      expect(screen.getByText(/updates.status.availableTitle/)).toBeInTheDocument()
    })
  })

  it('navigates to settings updates section when native menu fires while authenticated', async () => {
    let triggerNativeMenu: (() => void) | null = null
    const bridge = createMockBridge({
      onOpenUpdatesSettings: vi.fn((cb) => {
        triggerNativeMenu = cb
        return () => {
          triggerNativeMenu = null
        }
      }),
    })
    registerDesktopBridge(bridge)
    useAuthStore.setState({ user: createMockUser(), isAuthenticated: true })
    useServerConfigStore.setState({
      isConfigured: true,
      isInitialized: true,
      apiUrl: 'https://glean.example.com',
    })

    function LocationSpy() {
      const loc = useLocation()
      return <div data-testid="location">{`${loc.pathname}${loc.search}`}</div>
    }

    render(
      <MemoryRouter initialEntries={['/reader']}>
        <DesktopUpdatesHost />
        <LocationSpy />
      </MemoryRouter>
    )

    await waitFor(() => expect(bridge.onOpenUpdatesSettings).toHaveBeenCalledTimes(1))

    act(() => {
      triggerNativeMenu?.()
    })

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/settings?section=updates')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(bridge.checkForUpdates).toHaveBeenCalledWith('stable')
    })
  })

  it('does not wedge future checks or channel switches after an early-return check during download', async () => {
    let failDownload!: (result: { success: boolean; error?: string }) => void
    const checkForUpdates = vi.fn().mockResolvedValue({
      available: true,
      channel: 'stable',
      currentVersion: '0.3.1',
      version: '0.3.2',
      isPrerelease: false,
      canAutoInstall: true,
    })
    const downloadAndInstallUpdate = vi.fn(
      () =>
        new Promise<{ success: boolean; error?: string }>((resolve) => {
          failDownload = resolve
        })
    )

    const bridge = createMockBridge({
      checkForUpdates,
      downloadAndInstallUpdate,
    })
    registerDesktopBridge(bridge)

    await useDesktopUpdateStore.getState().initialize()
    await useDesktopUpdateStore.getState().checkForUpdates()
    expect(checkForUpdates).toHaveBeenCalledTimes(1)

    // Start auto-install download
    const downloadPromise = useDesktopUpdateStore.getState().installOrDownloadUpdate()
    expect(useDesktopUpdateStore.getState().status).toBe('downloading')

    // Trigger checkForUpdates while downloading (hits early return)
    await useDesktopUpdateStore.getState().checkForUpdates()
    expect(checkForUpdates).toHaveBeenCalledTimes(1)

    // Fail the download and ensure retries and channel switches are not wedged
    failDownload({ success: false, error: 'Signature verification failed' })
    await downloadPromise
    expect(useDesktopUpdateStore.getState().status).toBe('error')

    await useDesktopUpdateStore.getState().checkForUpdates()
    expect(checkForUpdates).toHaveBeenCalledTimes(2)

    await useDesktopUpdateStore.getState().setChannel('prerelease')
    expect(bridge.setUpdateChannel).toHaveBeenCalledWith('prerelease')
    expect(useDesktopUpdateStore.getState().channel).toBe('prerelease')
  })

  it('promotes an in-flight silent background check to foreground feedback when explicitly triggered', async () => {
    let resolveFirstCheck!: (result: DesktopUpdateInfo) => void
    let resolveSecondCheck!: (result: DesktopUpdateInfo) => void
    const checkForUpdates = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DesktopUpdateInfo>((resolve) => {
            resolveFirstCheck = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<DesktopUpdateInfo>((resolve) => {
            resolveSecondCheck = resolve
          })
      )

    const bridge = createMockBridge({ checkForUpdates })
    registerDesktopBridge(bridge)

    await useDesktopUpdateStore.getState().initialize()

    // Case 1: silent check finds up-to-date after explicit foreground join
    const silentUpToDate = useDesktopUpdateStore.getState().checkForUpdates({ silent: true })
    expect(useDesktopUpdateStore.getState().status).toBe('idle')

    const explicitJoinUpToDate = useDesktopUpdateStore.getState().checkForUpdates()
    expect(useDesktopUpdateStore.getState().status).toBe('checking')
    expect(checkForUpdates).toHaveBeenCalledTimes(1)

    resolveFirstCheck({
      available: false,
      channel: 'stable',
      currentVersion: '0.3.1',
    })
    await Promise.all([silentUpToDate, explicitJoinUpToDate])
    expect(useDesktopUpdateStore.getState().status).toBe('not-available')

    // Case 2: silent check fails after explicit foreground join
    const silentError = useDesktopUpdateStore.getState().checkForUpdates({ silent: true })
    const explicitJoinError = useDesktopUpdateStore.getState().checkForUpdates()
    expect(useDesktopUpdateStore.getState().status).toBe('checking')
    expect(checkForUpdates).toHaveBeenCalledTimes(2)

    resolveSecondCheck({
      available: false,
      channel: 'stable',
      currentVersion: '0.3.1',
      error: 'Connection timed out',
    })
    await Promise.all([silentError, explicitJoinError])
    expect(useDesktopUpdateStore.getState().status).toBe('error')
    expect(useDesktopUpdateStore.getState().error).toBe('Connection timed out')
  })

  it('restarts a fresh check on the new channel instead of promoting an invalidated background check', async () => {
    let resolveStaleSilent!: (result: DesktopUpdateInfo) => void
    let resolveNewCheck!: (result: DesktopUpdateInfo) => void
    const checkForUpdates = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DesktopUpdateInfo>((resolve) => {
            resolveStaleSilent = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<DesktopUpdateInfo>((resolve) => {
            resolveNewCheck = resolve
          })
      )

    const bridge = createMockBridge({ checkForUpdates })
    registerDesktopBridge(bridge)

    await useDesktopUpdateStore.getState().initialize()

    // Startup silent background check begins on stable
    const staleSilentPromise = useDesktopUpdateStore.getState().checkForUpdates({ silent: true })
    expect(checkForUpdates).toHaveBeenCalledTimes(1)
    expect(checkForUpdates).toHaveBeenLastCalledWith('stable')

    // User switches channel to prerelease while stale silent check is still in flight
    await useDesktopUpdateStore.getState().setChannel('prerelease')
    expect(useDesktopUpdateStore.getState().channel).toBe('prerelease')

    // User clicks Check for Updates before stale silent check completes
    const freshCheckPromise = useDesktopUpdateStore.getState().checkForUpdates()
    expect(useDesktopUpdateStore.getState().status).toBe('checking')
    expect(checkForUpdates).toHaveBeenCalledTimes(2)
    expect(checkForUpdates).toHaveBeenLastCalledWith('prerelease')

    // Stale silent check finishes first and must be ignored without clobbering status
    resolveStaleSilent({
      available: false,
      channel: 'stable',
      currentVersion: '0.3.1',
    })
    await staleSilentPromise
    expect(useDesktopUpdateStore.getState().status).toBe('checking')

    // Fresh check completes on prerelease channel
    resolveNewCheck({
      available: true,
      channel: 'prerelease',
      currentVersion: '0.3.1',
      version: '0.3.2-beta.1',
      isPrerelease: true,
    })
    await freshCheckPromise
    expect(useDesktopUpdateStore.getState().status).toBe('available')
    expect(useDesktopUpdateStore.getState().updateInfo?.version).toBe('0.3.2-beta.1')
  })
})
