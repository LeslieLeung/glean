import '../helpers/editorGeometry'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bookmarkService } from '@glean/api-client'
import type { BookmarkAnnotation, EntryWithState } from '@glean/types'
import { ArticleReader } from '../../components/ArticleReader'
import { entryKeys } from '../../hooks/useEntries'
import { MOBILE_LAYOUT_QUERY } from '../../hooks/useMediaQuery'
import { useBookmarkStore } from '../../stores/bookmarkStore'
import { createMockEntry } from '../helpers/mockData'

vi.mock('@glean/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@glean/api-client', () => ({
  bookmarkService: {
    createEntryAnnotation: vi.fn(),
    getAnnotations: vi.fn(),
    getNote: vi.fn(),
  },
}))

let saved: BookmarkAnnotation[]
beforeEach(() => {
  saved = []
  vi.clearAllMocks()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  vi.spyOn(useBookmarkStore.getState(), 'fetchBookmarks').mockResolvedValue()
  vi.mocked(bookmarkService.getNote).mockResolvedValue({ body: '', revision: 0, updated_at: null })
  vi.mocked(bookmarkService.getAnnotations).mockImplementation(async () => [...saved])
  vi.mocked(bookmarkService.createEntryAnnotation).mockImplementation(async (_entryId, data) => {
    const annotation = { ...data, id: 'a1', revision: 1, created_at: '', updated_at: '' }
    saved.push(annotation)
    return { bookmark_id: 'b1', annotation }
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderReader(entry: EntryWithState) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(entryKeys.detail(entry.id), entry)
  function Reader() {
    const { data } = useQuery({
      queryKey: entryKeys.detail(entry.id),
      queryFn: async () => entry,
      staleTime: Infinity,
    })
    return <ArticleReader entry={data!} />
  }
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <Reader />
    </QueryClientProvider>
  )
  return container.querySelector('article')!
}

async function selectPassage(article: HTMLElement) {
  const range = document.createRange()
  range.setStart(article.querySelector('p')!.firstChild!, 0)
  range.setEnd(article.querySelector('p')!.firstChild!, 7)
  Object.defineProperty(range, 'getBoundingClientRect', {
    value: () => new DOMRect(200, 300, 160, 24),
  })
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent(document, new Event('selectionchange'))
  return within(await screen.findByRole('toolbar', { name: 'knowledge.selectionActions' }))
}

it('archives an RSS article and restores the saved highlight in the current reader', async () => {
  const entry = createMockEntry({ summary: '<p>Passage from an RSS summary</p>' })
  const article = renderReader(entry)
  const toolbar = await selectPassage(article)

  expect(bookmarkService.getAnnotations).not.toHaveBeenCalled()
  fireEvent.click(toolbar.getByRole('button', { name: 'knowledge.highlight' }))
  await screen.findByRole('button', { name: 'actions.archived' })
  expect(bookmarkService.createEntryAnnotation).toHaveBeenCalledWith(
    entry.id,
    expect.objectContaining({ exact: 'Passage', start: 0, end: 7, body: '', color: 'yellow' }),
    expect.any(String)
  )
  await waitFor(() => expect(article.querySelector('mark')?.textContent).toBe('Passage'))
})

it('keeps the note and quote on mobile when saving fails, and archives on retry', async () => {
  const matchMedia = window.matchMedia
  vi.stubGlobal('matchMedia', (query: string) => ({
    ...matchMedia(query),
    matches: query === MOBILE_LAYOUT_QUERY,
  }))
  const entry = createMockEntry({ content: '<p>Passage from an RSS article</p>' })
  const article = renderReader(entry)
  const toolbar = await selectPassage(article)
  expect(screen.getByRole('toolbar').getAttribute('data-placement')).toBe('below')
  fireEvent.click(toolbar.getByRole('button', { name: 'knowledge.annotate' }))

  const editor = await screen.findByRole('textbox', { name: 'knowledge.newAnnotation' })
  expect(bookmarkService.createEntryAnnotation).not.toHaveBeenCalled()
  editor.focus()
  fireEvent.paste(editor, {
    clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'My note' : '') },
  })
  vi.mocked(bookmarkService.createEntryAnnotation).mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'knowledge.save' }))

  await screen.findByText('knowledge.saveFailed')
  expect(editor.textContent).toBe('My note')
  expect(screen.getByText('Passage')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'knowledge.save' }))

  await screen.findByRole('button', { name: 'actions.archived' })
  expect(bookmarkService.createEntryAnnotation).toHaveBeenLastCalledWith(
    entry.id,
    expect.objectContaining({ exact: 'Passage', body: 'My note' }),
    expect.any(String)
  )
  const attempts = vi.mocked(bookmarkService.createEntryAnnotation).mock.calls
  expect(attempts[1][2]).toBe(attempts[0][2])
})
