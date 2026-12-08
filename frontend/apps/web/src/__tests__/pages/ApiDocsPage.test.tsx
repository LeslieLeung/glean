import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { changeLanguage } from '@glean/i18n'
import ApiDocsPage from '@/pages/ApiDocsPage'
import { useAuthStore } from '@/stores/authStore'
import { useLanguageStore } from '@/stores/languageStore'
import { useServerConfigStore } from '@/stores/serverConfigStore'
import { useThemeStore } from '@/stores/themeStore'

const writeTextMock = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.palette
  changeLanguage('en')
  useLanguageStore.setState({ language: 'en' })
  useThemeStore.setState({
    theme: 'dark',
    lightPalette: 'classic',
    darkPalette: 'classic',
    resolvedTheme: 'dark',
  })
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

  it('switches theme and language using Glean shared stores', async () => {
    renderPage()

    // Switch to light mode
    fireEvent.click(screen.getByRole('button', { name: 'Light' }))
    expect(useThemeStore.getState().theme).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')

    // Switch back to dark mode
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
    expect(useThemeStore.getState().theme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBeUndefined()

    // Switch language to Simplified Chinese
    fireEvent.click(screen.getByRole('button', { name: 'Switch language' }))
    expect(useLanguageStore.getState().language).toBe('zh-CN')
    expect(localStorage.getItem('glean-language')).toBe('zh-CN')
    expect(await screen.findByRole('heading', { name: 'Glean 外部 API 文档' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '虚拟订阅内容写入 API' })).toBeInTheDocument()
  })

  it('serializes Markdown newlines cleanly in the Single Markdown Entry cURL example', async () => {
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Copy Single Markdown Entry (cURL)' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1))

    const copiedCurl = writeTextMock.mock.calls[0][0] as string
    const match = copiedCurl.match(/-d '([\s\S]+)'$/)
    expect(match).not.toBeNull()
    const payload = JSON.parse(match![1]) as { content: string }
    expect(payload.content).toBe('## Key Takeaways\n\n- Point 1\n- Point 2')
  })
})
