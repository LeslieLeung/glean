import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { feedService } from '@glean/api-client'
import { SubscriptionsTab } from '@/components/tabs/SubscriptionsTab'
import { useFolderStore } from '@/stores/folderStore'
import { createQueryWrapper } from '../helpers/queryWrapper'
import { createMockSubscription } from '../helpers/mockData'

vi.mock('@glean/api-client', () => ({
  entryService: { getContentCategories: vi.fn().mockResolvedValue([]) },
  feedService: {
    getSubscriptions: vi.fn(),
    getRefreshStatus: vi.fn(),
    updateSubscription: vi.fn(),
    importOPML: vi.fn(),
    batchUpdateSubscriptionAutomation: vi.fn(),
  },
  folderService: {},
}))
vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

const subscription = createMockSubscription({
  folder_id: 'child',
  feed: {
    ...createMockSubscription().feed,
    title: 'My Feed',
    error_count: 1,
    fetch_error_message: 'HTTP 404',
    last_fetched_at: '2026-01-01T00:00:00Z',
  },
})

beforeEach(() => {
  vi.clearAllMocks()
  useFolderStore.setState({
    error: null,
    loading: false,
    feedFolders: [
      {
        id: 'parent',
        name: 'Tech',
        type: 'feed',
        position: 0,
        children: [{ id: 'child', name: 'News', type: 'feed', position: 0, children: [] }],
      },
    ],
    fetchFolders: vi.fn().mockResolvedValue(undefined),
  })
  vi.mocked(feedService.getSubscriptions).mockResolvedValue({
    items: [subscription],
    page: 1,
    per_page: 10,
    total: 1,
    total_pages: 1,
  })
  vi.mocked(feedService.getRefreshStatus).mockResolvedValue({
    status: 'idle',
    job_id: 'j1',
    feed_id: subscription.feed_id,
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderTab() {
  const { wrapper } = createQueryWrapper()
  render(<SubscriptionsTab />, { wrapper })
}

describe('Manage Feeds', () => {
  it('applies one automation to subscriptions selected across pages', async () => {
    vi.useFakeTimers()
    vi.mocked(feedService.getSubscriptions).mockImplementation(async ({ page } = {}) => ({
      items: [
        page === 2
          ? {
              ...subscription,
              id: 'second-sub',
              feed: { ...subscription.feed, title: 'Other Feed' },
            }
          : subscription,
      ],
      page: page ?? 1,
      per_page: 10,
      total: 2,
      total_pages: 2,
    }))
    vi.mocked(feedService.batchUpdateSubscriptionAutomation).mockResolvedValue(undefined)
    renderTab()

    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText('My Feed')).toBeVisible()
    fireEvent.click(screen.getByRole('checkbox', { name: 'automations.selectPage' }))
    expect(screen.getByRole('checkbox', { name: 'automations.selectSubscription' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'manageSubscriptions.nextPage' }))

    // The initial search value should leave page two active past the debounce interval.
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(screen.getByText('Other Feed')).toBeVisible()
    vi.useRealTimers()
    fireEvent.click(screen.getByRole('checkbox', { name: 'automations.selectSubscription' }))
    fireEvent.click(screen.getByRole('button', { name: 'automations.batchAction' }))
    const rule = await screen.findByRole('switch', { name: 'automations.autoReadAds' })
    expect(rule).toBeChecked()
    fireEvent.click(rule)
    fireEvent.click(screen.getByRole('button', { name: 'automations.apply' }))

    await waitFor(() =>
      expect(feedService.batchUpdateSubscriptionAutomation).toHaveBeenCalledWith({
        subscription_ids: [subscription.id, 'second-sub'],
        auto_read_ads: false,
      })
    )
    expect(await screen.findByText('automations.disabledResult')).toBeVisible()
  })

  it('shows the default RSS icon when a feed icon is missing or fails to load', async () => {
    const iconUrl = 'https://example.com/favicon.ico'
    vi.mocked(feedService.getSubscriptions).mockResolvedValue({
      items: [
        subscription,
        {
          ...subscription,
          id: 'with-icon',
          feed: { ...subscription.feed, title: 'Feed with icon', icon_url: iconUrl },
        },
      ],
      page: 1,
      per_page: 10,
      total: 2,
      total_pages: 1,
    })

    renderTab()

    const missingIconRow = (await screen.findByText('My Feed')).closest('li')
    const imageRow = (await screen.findByText('Feed with icon')).closest('li')
    const image = imageRow?.querySelector('img')
    expect(missingIconRow?.querySelector('svg.lucide-rss')).toBeInTheDocument()
    expect(image).toHaveAttribute('src', iconUrl)

    fireEvent.error(image!)

    expect(image).not.toBeInTheDocument()
    expect(imageRow?.querySelector('svg.lucide-rss')).toBeInTheDocument()
  })

  it('shows full folder paths, health details and opens the shared edit dialog', async () => {
    renderTab()
    await screen.findByText('My Feed')
    expect(screen.getByText('Tech / News')).toBeInTheDocument()
    expect(screen.getByText('manager.fetchFailed')).toBeInTheDocument()
    expect(screen.getByText('HTTP 404')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('dialogs.editFeed.title')
    expect(screen.getByLabelText('manageSubscriptions.feedUrlOrWebsite')).toHaveAttribute(
      'readonly'
    )
  })

  it('filters a parent folder including descendants and defaults additions to that folder', async () => {
    renderTab()
    await screen.findByText('My Feed')
    const allFeeds = screen.getByRole('button', { name: 'manager.allFeeds' })
    expect(allFeeds).toHaveAttribute('aria-current', 'page')
    expect(allFeeds.className).toContain('bg-primary/10')
    expect(allFeeds.className).toContain('text-primary')

    const tech = screen.getByRole('button', { name: 'Tech' })
    expect(tech).not.toHaveAttribute('aria-current')
    fireEvent.click(tech)
    expect(tech).toHaveAttribute('aria-current', 'page')
    expect(tech.className).toContain('bg-primary/10')
    expect(tech.className).toContain('text-primary')
    expect(allFeeds).not.toHaveAttribute('aria-current')
    await waitFor(() =>
      expect(feedService.getSubscriptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ folder_id: 'parent', include_descendants: true, page: 1 })
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'actions.addFeed' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('dialogs.addFeed.title')
    const pickers = screen.getAllByRole('combobox')
    expect(pickers[pickers.length - 1]).toHaveTextContent('Tech')
  })

  it('filters failed feeds across folders and combines the filter with search', async () => {
    renderTab()
    await screen.findByText('My Feed')
    const failed = screen.getByRole('button', { name: 'manager.failed' })
    const buttons = Array.from(screen.getByRole('navigation').querySelectorAll('button'))
    expect(buttons.slice(0, 3).map((button) => button.textContent)).toEqual([
      'manager.allFeeds',
      'manager.failed',
      'manager.ungrouped',
    ])
    fireEvent.click(failed)
    await waitFor(() => {
      expect(feedService.getSubscriptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ failed_only: true, folder_id: undefined, page: 1 })
      )
      expect(failed).toHaveAttribute('aria-current', 'page')
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'manager.search' }), {
      target: { value: 'My Feed' },
    })
    await waitFor(() =>
      expect(feedService.getSubscriptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ failed_only: true, search: 'My Feed', page: 1 })
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'manager.allFeeds' }))
    await waitFor(() =>
      expect(feedService.getSubscriptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ failed_only: false, folder_id: undefined })
      )
    )
  })

  it('shows a dedicated empty state for failed feeds', async () => {
    vi.mocked(feedService.getSubscriptions).mockResolvedValue({
      items: [],
      page: 1,
      per_page: 10,
      total: 0,
      total_pages: 1,
    })
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: 'manager.failed' }))
    expect(await screen.findByText('manager.noFailedFeeds')).toBeInTheDocument()
    expect(screen.getByText('manager.noFailedFeedsDescription')).toBeInTheDocument()
    expect(screen.queryByText('manager.emptyFolder')).not.toBeInTheDocument()
  })

  it('distinguishes ungrouped from all feeds in the query', async () => {
    renderTab()
    await screen.findByText('My Feed')
    fireEvent.click(screen.getByRole('button', { name: 'manager.ungrouped' }))
    await waitFor(() =>
      expect(feedService.getSubscriptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ folder_id: null, include_descendants: false })
      )
    )
  })
})
