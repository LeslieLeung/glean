import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FeedStatus, type Subscription } from '@glean/types'
import { feedService } from '@glean/api-client'
import { EditFeedDialog } from '@/components/dialogs/AddFeedDialog'
import { useServerConfigStore } from '@/stores/serverConfigStore'
import { createQueryWrapper } from '../helpers/queryWrapper'

vi.mock('@glean/api-client', () => ({
  entryService: { getContentCategories: vi.fn().mockResolvedValue([{ id: 'ad', label: 'Ads' }]) },
  feedService: {
    getArticleFetchRules: vi.fn(),
    validateFeed: vi.fn(),
    discoverFeed: vi.fn(),
    updateSubscription: vi.fn(),
    createVirtualFeed: vi.fn(),
    updateVirtualFeed: vi.fn(),
  },
  folderService: {
    getFolders: vi.fn().mockResolvedValue({ folders: [] }),
  },
}))

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

const virtualSubscription: Subscription = {
  id: 'sub-1',
  user_id: 'user-1',
  feed_id: 'vf-123',
  custom_title: null,
  folder_id: null,
  created_at: '2026-12-01T00:00:00Z',
  unread_count: 0,
  feed: {
    id: 'vf-123',
    url: 'virtual://glean/feeds/vf-123',
    source_type: 'virtual',
    owner_user_id: 'user-1',
    ingest_config: {
      default_author: 'Bot',
      enable_embedding: true,
      skip_classification: true,
      auto_fetch_fulltext: false,
    },
    title: 'Agent Digest',
    site_url: null,
    description: 'Automated updates',
    icon_url: null,
    language: null,
    status: FeedStatus.ACTIVE,
    error_count: 0,
    fetch_error_message: null,
    last_success_at: null,
    last_fetched_at: null,
    last_entry_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
}

describe('EditFeedDialog virtual feed ingest endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useServerConfigStore.setState({ apiUrl: null })
  })

  afterEach(() => {
    cleanup()
    useServerConfigStore.setState({ apiUrl: null })
  })

  it('uses configured desktop server URL when running in desktop app', async () => {
    useServerConfigStore.setState({ apiUrl: 'https://glean.desktop.example/' })

    const { wrapper } = createQueryWrapper()
    render(<EditFeedDialog subscription={virtualSubscription} onClose={vi.fn()} />, {
      wrapper,
    })

    expect(
      await screen.findByText('https://glean.desktop.example/api/ingest/feeds/vf-123/entries')
    ).toBeInTheDocument()
  })

  it('falls back to window.location.origin on the web', async () => {
    const { wrapper } = createQueryWrapper()
    render(<EditFeedDialog subscription={virtualSubscription} onClose={vi.fn()} />, {
      wrapper,
    })

    const expectedOrigin = window.location.origin.replace(/\/+$/, '')
    expect(
      await screen.findByText(`${expectedOrigin}/api/ingest/feeds/vf-123/entries`)
    ).toBeInTheDocument()
  })

  it('saves the automation from an existing virtual subscription', async () => {
    const { wrapper } = createQueryWrapper()
    vi.mocked(feedService.updateVirtualFeed).mockResolvedValue(virtualSubscription)
    render(<EditFeedDialog subscription={virtualSubscription} onClose={vi.fn()} />, { wrapper })

    const rule = await screen.findByRole('switch', { name: 'automations.autoReadAds' })
    expect(screen.getByText('automations.classificationUnavailable')).toBeVisible()
    fireEvent.click(rule)
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() =>
      expect(feedService.updateVirtualFeed).toHaveBeenCalledWith(
        virtualSubscription.feed_id,
        expect.objectContaining({ auto_read_ads: true })
      )
    )
  })
})
