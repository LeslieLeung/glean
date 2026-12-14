import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiTokenService } from '@glean/api-client'
import type { APIToken, User } from '@glean/types'
import { APITokensTab } from '@/components/tabs/APITokensTab'
import { useAuthStore } from '@/stores/authStore'
import { useServerConfigStore } from '@/stores/serverConfigStore'
import { createQueryWrapper } from '../helpers/queryWrapper'

vi.mock('@glean/api-client', () => ({
  apiTokenService: {
    getTokens: vi.fn(),
    createToken: vi.fn(),
    updateToken: vi.fn(),
    revokeToken: vi.fn(),
  },
  feedService: {
    syncAllSubscriptions: vi
      .fn()
      .mockResolvedValue({ data: { items: [], etag: 'e1' }, etag: 'e1' }),
  },
}))

const mockI18n = { language: 'en' }

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: mockI18n,
  }),
}))

const mockUser: User = {
  id: 'user-123',
  email: 'alice@example.com',
  name: 'Alice',
  username: 'alice',
  phone: null,
  avatar_url: null,
  is_active: true,
  is_verified: true,
  settings: null,
  created_at: '2026-01-01T00:00:00Z',
}

const activeToken: APIToken = {
  id: 'token-1',
  name: 'Claude Desktop',
  token_prefix: 'glean_abcdefghij',
  scopes: ['mcp:read', 'reader:sync', 'extension:write'],
  scoped_feed_ids: null,
  supports_fever: true,
  last_used_at: '2026-12-01T10:00:00Z',
  expires_at: null,
  created_at: '2026-11-01T00:00:00Z',
}

const expiredToken: APIToken = {
  id: 'token-2',
  name: 'Old Reader',
  token_prefix: 'glean_1234567890',
  scopes: ['reader:sync'],
  scoped_feed_ids: null,
  supports_fever: true,
  last_used_at: null,
  expires_at: '2020-01-01T00:00:00Z',
  created_at: '2019-11-01T00:00:00Z',
}

const writeTextMock = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  vi.clearAllMocks()
  mockI18n.language = 'en'
  useServerConfigStore.setState({ apiUrl: null })
  useAuthStore.setState({ user: mockUser })
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: writeTextMock },
    configurable: true,
  })
  vi.mocked(apiTokenService.getTokens).mockResolvedValue({
    tokens: [activeToken, expiredToken],
  })
})

afterEach(() => {
  cleanup()
})

function renderTab() {
  const { wrapper } = createQueryWrapper()
  render(<APITokensTab />, { wrapper })
}

describe('APITokensTab', () => {
  it('renders tokens in a list with prefixes, usage info, and expired status', async () => {
    renderTab()

    await screen.findByText('Claude Desktop')
    expect(screen.getByText('glean_abcdefghij...')).toBeInTheDocument()
    expect(screen.getByText('Old Reader')).toBeInTheDocument()
    expect(screen.getByText('glean_1234567890...')).toBeInTheDocument()
    expect(screen.getByText('apiTokens.expired')).toBeInTheDocument()
    expect(screen.getAllByText('apiTokens.neverUsed').length).toBeGreaterThan(0)
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it('shows one create action when no tokens exist', async () => {
    vi.mocked(apiTokenService.getTokens).mockResolvedValue({ tokens: [] })
    renderTab()

    await screen.findByText('apiTokens.noTokens')
    expect(screen.getByRole('button', { name: 'apiTokens.createToken' })).toBeInTheDocument()
  })

  it('creates a token and lets the user copy the generated secret', async () => {
    vi.mocked(apiTokenService.createToken).mockResolvedValue({
      ...activeToken,
      id: 'token-3',
      name: 'Reeder iOS',
      token_prefix: 'glean_newtoken12',
      token: 'glean_newtoken1234567890secret',
    })

    renderTab()
    await screen.findByText('Claude Desktop')

    fireEvent.click(screen.getByRole('button', { name: 'apiTokens.createToken' }))
    const input = await screen.findByLabelText('apiTokens.tokenName')
    fireEvent.change(input, { target: { value: 'Reeder iOS' } })
    fireEvent.click(screen.getByRole('button', { name: 'apiTokens.create' }))

    await waitFor(() =>
      expect(apiTokenService.createToken).toHaveBeenCalledWith({
        name: 'Reeder iOS',
        expires_in_days: null,
        scopes: ['mcp:read', 'reader:sync', 'extension:write'],
        scoped_feed_ids: null,
      })
    )

    expect(await screen.findByText('glean_newtoken1234567890secret')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'apiTokens.copy' }))
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith('glean_newtoken1234567890secret')
    )
  })

  it('revokes a token after confirmation', async () => {
    vi.mocked(apiTokenService.revokeToken).mockResolvedValue(undefined)

    renderTab()
    await screen.findByText('Claude Desktop')

    const revokeButtons = screen.getAllByRole('button', {
      name: 'apiTokens.revokeAriaLabel:{"name":"Claude Desktop"}',
    })
    fireEvent.click(revokeButtons[0])

    expect(await screen.findByText('apiTokens.revokeTitle')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'apiTokens.revoke' }))

    await waitFor(() => expect(apiTokenService.revokeToken).toHaveBeenCalledWith('token-1'))
  })

  it('switches between MCP, FreshRSS, Fever, and Browser Extension guide tabs and copies values', async () => {
    renderTab()
    await screen.findByText('Claude Desktop')

    const origin = window.location.origin

    // MCP tab is active by default
    expect(screen.getByText(`${origin}/mcp/mcp`)).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.fields.serverUrl' })
    )
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(`${origin}/mcp/mcp`))

    // Copy MCP JSON config
    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.mcp.configTitle' })
    )
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenLastCalledWith(expect.stringContaining(`${origin}/mcp/mcp`))
    )

    // Switch to FreshRSS tab
    fireEvent.click(screen.getByRole('tab', { name: 'apiTokens.guides.tabs.freshrss' }))
    expect(await screen.findByText(`${origin}/api/greader.php`)).toBeInTheDocument()
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.fields.serverUrl' })
    )
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith(`${origin}/api/greader.php`))

    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.fields.username' })
    )
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith('alice@example.com'))

    // Switch to Fever tab
    fireEvent.click(screen.getByRole('tab', { name: 'apiTokens.guides.tabs.fever' }))
    expect(await screen.findByText(`${origin}/api/fever/`)).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.fields.serverUrl' })
    )
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith(`${origin}/api/fever/`))

    // Switch to Browser Extension tab
    fireEvent.click(screen.getByRole('tab', { name: 'apiTokens.guides.tabs.extension' }))
    expect(await screen.findByText(origin)).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.copy apiTokens.guides.fields.serverUrl' })
    )
    await waitFor(() => expect(writeTextMock).toHaveBeenLastCalledWith(origin))
  })

  it('uses the configured desktop server URL and falls back to account ID for email-less users', async () => {
    useServerConfigStore.setState({ apiUrl: 'https://glean.example.org' })
    useAuthStore.setState({ user: { ...mockUser, email: null } })

    renderTab()
    await screen.findByText('Claude Desktop')

    expect(await screen.findByText('https://glean.example.org/mcp/mcp')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'apiTokens.guides.tabs.freshrss' }))
    expect(await screen.findByText('https://glean.example.org/api/greader.php')).toBeInTheDocument()
    expect(screen.getByText('user-123')).toBeInTheDocument()
    expect(screen.getByText('apiTokens.guides.fields.usernameAccountIdHint')).toBeInTheDocument()
  })

  it('formats token dates using Chinese locale when language is zh-CN', async () => {
    mockI18n.language = 'zh-CN'
    vi.mocked(apiTokenService.getTokens).mockResolvedValue({
      tokens: [
        {
          ...activeToken,
          last_used_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          expires_at: '2027-06-01T12:00:00Z',
        },
      ],
    })

    renderTab()
    await screen.findByText('Claude Desktop')

    expect(screen.getByText('2027年6月1日')).toBeInTheDocument()
    expect(screen.getAllByText(/小时前/).length).toBeGreaterThan(0)
  })

  it('copies and previews English agent instructions and links to API docs in the Ingest API tab', async () => {
    useServerConfigStore.setState({ apiUrl: 'https://glean.example.org' })
    renderTab()
    await screen.findByText('Claude Desktop')

    // Connection Guides header links to the unified API docs page
    const headerDocsLink = screen.getByRole('link', { name: 'apiTokens.guides.apiDocs' })
    expect(headerDocsLink).toHaveAttribute('href', '/docs/api')

    // Switch to Ingest API tab
    fireEvent.click(screen.getByRole('tab', { name: 'apiTokens.guides.tabs.ingest' }))
    expect(
      await screen.findByText('https://glean.example.org/api/ingest/entries')
    ).toBeInTheDocument()

    // Full instruction text is hidden inline by default
    expect(
      screen.queryByText(/You can push articles, summaries, or digests/i)
    ).not.toBeInTheDocument()

    // Copy instruction for agents button copies English prompt pointing to /api/ingest/llms.txt
    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.guides.ingest.copyAgentInstruction' })
    )
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringContaining('https://glean.example.org/api/ingest/llms.txt')
      )
    )
    expect(writeTextMock).toHaveBeenCalledWith(
      expect.stringContaining('https://glean.example.org/api/ingest')
    )

    // Preview button opens dialog showing the exact instruction and llms.txt link
    fireEvent.click(
      screen.getByRole('button', { name: 'apiTokens.guides.ingest.previewAgentInstruction' })
    )
    expect(await screen.findByText('apiTokens.guides.ingest.agentPreviewTitle')).toBeInTheDocument()
    expect(screen.getByText(/You can push articles, summaries, or digests/i)).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'apiTokens.guides.ingest.openLlmsTxt' })
    ).toHaveAttribute('href', 'https://glean.example.org/api/ingest/llms.txt')
  })
})
