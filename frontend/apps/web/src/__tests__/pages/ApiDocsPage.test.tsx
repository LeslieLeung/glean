import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import ApiDocsPage from '@/pages/ApiDocsPage'
import { useAuthStore } from '@/stores/authStore'
import { useServerConfigStore } from '@/stores/serverConfigStore'

const writeTextMock = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  vi.clearAllMocks()
  useServerConfigStore.setState({ apiUrl: 'https://glean.example.org' })
  useAuthStore.setState({ isAuthenticated: false, user: null })
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: writeTextMock },
    configurable: true,
  })
})

afterEach(() => {
  cleanup()
})

function renderPage(initialEntry = '/docs/api') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ApiDocsPage />
    </MemoryRouter>
  )
}

describe('ApiDocsPage', () => {
  it('renders all external API sections and machine-readable llms.txt links', () => {
    renderPage()

    expect(
      screen.getByRole('heading', { name: 'Glean External API Reference' })
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Virtual Feed Ingest API' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'MCP Server (AI Assistants)' })).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Browser Extension / Quick Capture API' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'FreshRSS / Google Reader Sync API' })
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Fever v3 Sync API' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Health Check' })).toBeInTheDocument()

    expect(screen.getByText('https://glean.example.org/api/llms.txt')).toBeInTheDocument()
    expect(screen.getByText('https://glean.example.org/api/ingest/llms.txt')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
  })

  it('links back to API Tokens settings when authenticated and copies agent instructions', async () => {
    useAuthStore.setState({ isAuthenticated: true })
    renderPage()

    expect(screen.getByRole('link', { name: 'Back to API Tokens' })).toHaveAttribute(
      'href',
      '/settings?section=api-tokens'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Copy instruction for agents' }))
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringContaining('https://glean.example.org/api/ingest/llms.txt')
      )
    )
  })
})
