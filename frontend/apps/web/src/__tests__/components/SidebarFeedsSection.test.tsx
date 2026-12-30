import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FeedStatus } from '@glean/types'
import { afterEach, expect, it, vi } from 'vitest'
import { SidebarFeedsSection } from '@/components/sidebar/SidebarFeedsSection'
import { useAuthStore } from '@/stores/authStore'
import {
  createMockFolderTreeNode,
  createMockSubscription,
  createMockUser,
} from '../helpers/mockData'
import { createQueryWrapper } from '../helpers/queryWrapper'

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

afterEach(() => {
  cleanup()
  useAuthStore.getState().setUser(null)
})

function renderFeeds() {
  const { wrapper } = createQueryWrapper()
  const { feed } = createMockSubscription()

  render(
    <SidebarFeedsSection
      isSidebarOpen
      isMobileSidebarOpen={false}
      isFeedsSectionExpanded
      onToggleFeedsSection={vi.fn()}
      onAddFeed={vi.fn()}
      onCreateFolder={vi.fn()}
      onRefreshAll={vi.fn()}
      refreshAllPending={false}
      onImportOPML={vi.fn()}
      importPending={false}
      onExportOPML={vi.fn()}
      exportPending={false}
      onFeedSelect={vi.fn()}
      onSmartViewSelect={vi.fn()}
      isSmartView={false}
      isReaderPage
      feedFolders={[createMockFolderTreeNode({ id: 'folder' })]}
      subscriptionsByFolder={{ folder: [createMockSubscription({ unread_count: 42 })] }}
      ungroupedSubscriptions={[
        createMockSubscription({
          id: 'with-unread',
          unread_count: 21,
          feed: {
            ...feed,
            title: 'Feed without a favicon',
            status: FeedStatus.ERROR,
            fetch_error_message: 'HTTP 404',
          },
        }),
        createMockSubscription({
          id: 'without-unread',
          feed: {
            ...feed,
            title: 'Feed with a favicon',
            icon_url: 'https://example.com/favicon.png',
            status: FeedStatus.ERROR,
            fetch_error_message: 'Connection timed out',
          },
        }),
        createMockSubscription({
          id: 'retrying',
          feed: { ...feed, error_count: 1, fetch_error_message: 'Temporary failure' },
        }),
      ]}
      expandedFolders={new Set()}
      toggleFolder={vi.fn()}
      draggedFeed={null}
      setDraggedFeed={vi.fn()}
      dragOverFolderId={null}
      setDragOverFolderId={vi.fn()}
    />,
    { wrapper }
  )
}

it('toggles feed and collapsed folder counts without hiding fetch errors', () => {
  renderFeeds()
  expect(screen.getByText('21')).toBeInTheDocument()
  expect(screen.getByText('42')).toBeInTheDocument()

  act(() => {
    useAuthStore.getState().setUser(createMockUser({ settings: { show_unread_counts: false } }))
  })
  expect(screen.queryByText('21')).toBeNull()
  expect(screen.queryByText('42')).toBeNull()
  expect(screen.getByTitle('HTTP 404')).toBeInTheDocument()
})

it('shows fetch errors and fallback icons for sidebar feeds', () => {
  renderFeeds()
  const withIcon = screen.getByRole('button', { name: 'Feed with a favicon' })
  const favicon = withIcon.querySelector('img')!
  const iconSlot = favicon.parentElement!
  expect(iconSlot.querySelector('svg.lucide-rss')).toBeInTheDocument()
  fireEvent.load(favicon)
  expect(withIcon.querySelector('svg.lucide-rss')).toBeNull()
  fireEvent.error(favicon)
  expect(iconSlot.querySelector('svg.lucide-rss')).toBeInTheDocument()

  expect(
    screen.getByRole('button', { name: 'Feed without a favicon' }).querySelector('svg.lucide-rss')
  ).toBeInTheDocument()
  expect(screen.getByTitle('HTTP 404').previousElementSibling).toBe(screen.getByText('21'))
  expect(screen.getByTitle('Connection timed out').previousElementSibling).toBeNull()
  expect(screen.queryByTitle('Temporary failure')).not.toBeInTheDocument()
})
