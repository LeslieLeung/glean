import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  apiClient,
  bookmarkService,
  folderService,
  registerDesktopBridge,
  tagService,
  type DesktopBridge,
} from '@glean/api-client'
import { ApiConfigDialog } from '@/components/ApiConfigDialog'
import { useAuthStore } from '@/stores/authStore'
import { useBookmarkStore } from '@/stores/bookmarkStore'
import { useFolderStore } from '@/stores/folderStore'
import { resetUserData } from '@/stores/resetUserData'
import { useServerConfigStore } from '@/stores/serverConfigStore'
import { useTagStore } from '@/stores/tagStore'
import {
  createMockBookmark,
  createMockFolderTreeNode,
  createMockTagWithCounts,
  createMockUser,
} from '../helpers/mockData'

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
    vi.restoreAllMocks()
    useAuthStore.getState().setUser(null)
    useServerConfigStore.setState(useServerConfigStore.getInitialState())
    apiClient.clearApiUrlCache()
    resetUserData()
    localStorage.clear()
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

  it('clears the previous server data and ignores its outstanding list requests on switch', async () => {
    const bookmarks = [createMockBookmark()]
    const feedFolders = [createMockFolderTreeNode({ type: 'feed' })]
    const bookmarkFolders = [createMockFolderTreeNode({ type: 'bookmark' })]
    const tags = [createMockTagWithCounts()]
    useAuthStore.getState().setUser(createMockUser())
    useServerConfigStore.setState({ apiUrl: 'http://localhost:8000' })
    useBookmarkStore.setState({ bookmarks, total: 1, filters: { page: 2 } })
    useFolderStore.setState({ feedFolders, bookmarkFolders })
    useTagStore.setState({ tags })
    localStorage.setItem('glean_subscriptions_cache', '[]')
    localStorage.setItem('glean_subscriptions_etag', 'old-etag')

    let finishRequests!: () => void
    const pending = new Promise<void>((resolve) => {
      finishRequests = resolve
    })
    vi.spyOn(bookmarkService, 'getBookmarks').mockImplementation(async () => {
      await pending
      return { items: bookmarks, total: 1, page: 1, per_page: 20, pages: 1 }
    })
    vi.spyOn(folderService, 'getFolders').mockImplementation(async (type) => {
      await pending
      return { folders: type === 'feed' ? feedFolders : bookmarkFolders }
    })
    vi.spyOn(tagService, 'getTags').mockImplementation(async () => {
      await pending
      return { tags }
    })
    const oldRequests = Promise.all([
      useBookmarkStore.getState().fetchBookmarks(),
      useFolderStore.getState().fetchFolders('feed'),
      useFolderStore.getState().fetchFolders('bookmark'),
      useTagStore.getState().fetchTags(),
    ])

    openDialogWithDesktopBridge(vi.fn())
    const input = await screen.findByLabelText('config.serverUrl')
    await waitFor(() => expect(input).toHaveValue('http://localhost:8000'))
    fireEvent.change(input, { target: { value: 'https://new-backend.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'config.saveAndReload' }))

    await waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect(useServerConfigStore.getState().apiUrl).toBe('https://new-backend.example.com')
    expect(localStorage.getItem('glean_subscriptions_cache')).toBeNull()
    expect(localStorage.getItem('glean_subscriptions_etag')).toBeNull()
    expect(useBookmarkStore.getState()).toMatchObject({ bookmarks: [], total: 0, filters: {} })
    expect(useFolderStore.getState()).toMatchObject({ feedFolders: [], bookmarkFolders: [] })
    expect(useTagStore.getState().tags).toEqual([])

    await act(async () => {
      finishRequests()
      await oldRequests
    })
    expect(useBookmarkStore.getState().bookmarks).toEqual([])
    expect(useFolderStore.getState()).toMatchObject({ feedFolders: [], bookmarkFolders: [] })
    expect(useTagStore.getState().tags).toEqual([])
  })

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
