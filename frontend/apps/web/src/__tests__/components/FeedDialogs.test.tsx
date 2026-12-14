import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { entryService, feedService } from '@glean/api-client'
import { AddFeedDialog, EditFeedDialog } from '@/components/dialogs/AddFeedDialog'
import { useFolderStore } from '@/stores/folderStore'
import { createQueryWrapper } from '../helpers/queryWrapper'
import { createMockSubscription } from '../helpers/mockData'

vi.mock('@glean/api-client', () => ({
  entryService: { getContentCategories: vi.fn() },
  feedService: {
    validateFeed: vi.fn(),
    discoverFeed: vi.fn(),
    updateSubscription: vi.fn(),
    getArticleFetchRules: vi.fn(),
  },
  folderService: { getFolders: vi.fn() },
}))
vi.mock('@glean/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(entryService.getContentCategories).mockResolvedValue([{ id: 'ad', label: 'Ads' }])
  vi.mocked(feedService.getArticleFetchRules).mockResolvedValue({
    force_fulltext: false,
    css_selector: null,
    headless: false,
    request_origin: null,
    has_headers: false,
    has_cookie: false,
  })
  useFolderStore.setState({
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
})
afterEach(cleanup)

function renderAdd() {
  const { wrapper } = createQueryWrapper()
  const close = vi.fn()
  render(<AddFeedDialog defaultFolderId="child" onClose={close} />, { wrapper })
  fireEvent.change(screen.getByLabelText('manageSubscriptions.feedUrlOrWebsite'), {
    target: { value: 'https://example.com/' },
  })
  return { close }
}

describe('Feed dialogs', () => {
  it('retains invalid input and never calls the create endpoint', async () => {
    vi.mocked(feedService.validateFeed).mockRejectedValue({
      response: { data: { detail: 'No RSS feed found' } },
    })
    const { close } = renderAdd()
    fireEvent.click(screen.getByRole('button', { name: 'dialogs.addFeed.validate' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No RSS feed found')
    expect(screen.getByLabelText('manageSubscriptions.feedUrlOrWebsite')).toHaveValue(
      'https://example.com/'
    )
    expect(feedService.discoverFeed).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it('previews the validated URL and creates only after confirmation in the selected folder', async () => {
    vi.mocked(feedService.validateFeed).mockResolvedValue({
      url: 'https://example.com/rss',
      title: 'My RSS',
      existing_subscription_id: null,
    })
    vi.mocked(feedService.discoverFeed).mockResolvedValue(createMockSubscription())
    const { close } = renderAdd()
    fireEvent.click(screen.getByRole('button', { name: 'dialogs.addFeed.validate' }))
    await screen.findByText('My RSS')
    expect(feedService.discoverFeed).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox')).toHaveTextContent('Tech / News')
    fireEvent.click(screen.getByRole('button', { name: 'dialogs.addFeed.add' }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(feedService.discoverFeed).toHaveBeenCalledWith({
      url: 'https://example.com/rss',
      folder_id: 'child',
    })
  })

  it('invalidates the preview when the input URL changes', async () => {
    vi.mocked(feedService.validateFeed).mockResolvedValue({
      url: 'https://example.com/rss',
      title: 'My RSS',
      existing_subscription_id: null,
    })
    renderAdd()
    fireEvent.click(screen.getByRole('button', { name: 'dialogs.addFeed.validate' }))
    await screen.findByText('My RSS')
    fireEvent.change(screen.getByLabelText('manageSubscriptions.feedUrlOrWebsite'), {
      target: { value: 'https://other.example.com/' },
    })
    expect(screen.queryByText('My RSS')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'dialogs.addFeed.validate' })).toBeEnabled()
  })

  it('prevents duplicate subscriptions after validation', async () => {
    vi.mocked(feedService.validateFeed).mockResolvedValue({
      url: 'https://example.com/rss',
      title: 'Existing RSS',
      existing_subscription_id: 's1',
    })
    renderAdd()
    fireEvent.click(screen.getByRole('button', { name: 'dialogs.addFeed.validate' }))
    await screen.findByText(/dialogs.addFeed.alreadySubscribed/)
    expect(screen.getByRole('button', { name: 'dialogs.addFeed.add' })).toBeDisabled()
    expect(feedService.discoverFeed).not.toHaveBeenCalled()
  })

  it('edits title and folder together while keeping the URL read only', async () => {
    const { wrapper } = createQueryWrapper()
    const subscription = createMockSubscription({ custom_title: 'Custom', folder_id: 'child' })
    vi.mocked(feedService.updateSubscription).mockResolvedValue(subscription)
    const close = vi.fn()
    render(<EditFeedDialog subscription={subscription} onClose={close} />, { wrapper })
    expect(screen.getByLabelText('manageSubscriptions.feedUrlOrWebsite')).toHaveAttribute(
      'readonly'
    )
    fireEvent.change(screen.getByLabelText('dialogs.editFeed.customTitle'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(feedService.updateSubscription).toHaveBeenCalledWith(subscription.id, {
      custom_title: null,
      folder_id: 'child',
    })
  })

  it('updates fetch rules without overwriting an unchanged Cookie', async () => {
    const { wrapper } = createQueryWrapper()
    const subscription = createMockSubscription()
    const close = vi.fn()
    vi.mocked(feedService.updateSubscription).mockResolvedValue(subscription)
    vi.mocked(feedService.getArticleFetchRules).mockResolvedValue({
      force_fulltext: false,
      css_selector: null,
      headless: false,
      request_origin: 'https://example.com/',
      has_headers: true,
      has_cookie: true,
    })
    render(<EditFeedDialog subscription={subscription} onClose={close} />, { wrapper })
    fireEvent.click(screen.getByText('dialogs.editFeed.articleFetch.title'))
    fireEvent.click(await screen.findByLabelText('dialogs.editFeed.articleFetch.forceFulltext'))
    fireEvent.click(screen.getByLabelText('dialogs.editFeed.articleFetch.headless'))
    fireEvent.change(screen.getByLabelText('dialogs.editFeed.articleFetch.selector'), {
      target: { value: 'article' },
    })
    fireEvent.change(screen.getByLabelText('dialogs.editFeed.articleFetch.headers'), {
      target: { value: 'Referer: https://example.com/' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(feedService.updateSubscription).toHaveBeenCalledWith(subscription.id, {
      custom_title: null,
      folder_id: null,
      article_fetch_rules: {
        force_fulltext: true,
        css_selector: 'article',
        headless: true,
        request_origin: 'https://example.com/',
        headers: { Referer: 'https://example.com/' },
      },
    })
  })

  it('saves the ad automation independently of article fetch rules', async () => {
    const { wrapper } = createQueryWrapper()
    const subscription = createMockSubscription({ auto_read_ads: true })
    vi.mocked(entryService.getContentCategories).mockResolvedValue([])
    vi.mocked(feedService.updateSubscription).mockResolvedValue(subscription)
    render(<EditFeedDialog subscription={subscription} onClose={vi.fn()} />, { wrapper })

    expect(screen.getByText('dialogs.editFeed.general')).toBeVisible()
    expect(await screen.findByText('automations.classificationUnavailable')).toBeVisible()
    const rule = screen.getByRole('switch', { name: 'automations.autoReadAds' })
    expect(rule).toBeChecked()
    fireEvent.click(rule)
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() =>
      expect(feedService.updateSubscription).toHaveBeenCalledWith(subscription.id, {
        custom_title: null,
        folder_id: null,
        auto_read_ads: false,
      })
    )
  })
})
