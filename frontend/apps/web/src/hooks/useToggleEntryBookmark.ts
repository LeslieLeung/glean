import { useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bookmarkService } from '@glean/api-client'
import type { AnnotationAnchor, AnnotationColor, EntryWithState } from '@glean/types'
import { showBookmarkNotice } from '../stores/bookmarkNoticeStore'
import { useBookmarkStore } from '../stores/bookmarkStore'
import { useFolderStore } from '../stores/folderStore'
import { useTagStore } from '../stores/tagStore'
import { updateCachedEntries } from './useEntries'

function syncSavedBookmark(
  queryClient: ReturnType<typeof useQueryClient>,
  entry: Pick<EntryWithState, 'id' | 'url'>,
  bookmarkId: string
) {
  updateCachedEntries(
    queryClient,
    (cached) =>
      cached.id === entry.id || (!cached.bookmark_id && !!entry.url && cached.url === entry.url),
    (cached) => ({ ...cached, is_bookmarked: true, bookmark_id: bookmarkId })
  )
}

export function useCreateEntryAnnotation() {
  const queryClient = useQueryClient()
  const lastAttempt = useRef<{ payload: string; requestId: string } | null>(null)
  return useMutation({
    mutationFn: async ({
      entry,
      data,
    }: {
      entry: Pick<EntryWithState, 'id' | 'url'>
      data: AnnotationAnchor & { body: string; color: AnnotationColor }
    }) => {
      const payload = JSON.stringify([entry.id, data])
      // Reuse the ID when retrying an unchanged draft after a lost response.
      if (lastAttempt.current?.payload !== payload) {
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        const requestId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
        lastAttempt.current = { payload, requestId }
      }
      const attempt = lastAttempt.current
      const result = await bookmarkService.createEntryAnnotation(entry.id, data, attempt.requestId)
      if (lastAttempt.current === attempt) lastAttempt.current = null
      return result
    },
    onSuccess: ({ bookmark_id }, { entry }) => {
      syncSavedBookmark(queryClient, entry, bookmark_id)
      void useBookmarkStore.getState().fetchBookmarks(undefined, true)
    },
  })
}

export function useToggleEntryBookmark(entry: EntryWithState, onBookmarkChange?: () => void) {
  const queryClient = useQueryClient()
  const bookmarkToRemove = entry.is_bookmarked ? entry.bookmark_id : null

  return useMutation({
    mutationFn: async () => {
      if (bookmarkToRemove) {
        await bookmarkService.deleteBookmark(bookmarkToRemove)
        showBookmarkNotice('removed', bookmarkToRemove)
        return null
      }

      const saved = await bookmarkService.createBookmark({ entry_id: entry.id })
      showBookmarkNotice(saved.already_exists ? 'duplicate' : 'saved', saved.id)
      return saved.id
    },
    onSuccess: async (bookmarkId) => {
      if (bookmarkId) {
        syncSavedBookmark(queryClient, entry, bookmarkId)
      } else {
        updateCachedEntries(
          queryClient,
          (cached) => cached.bookmark_id === bookmarkToRemove,
          (cached) => ({ ...cached, is_bookmarked: false, bookmark_id: null })
        )
      }
      onBookmarkChange?.()
      await Promise.all([
        useBookmarkStore.getState().fetchBookmarks(),
        useFolderStore.getState().fetchFolders('bookmark'),
        useTagStore.getState().fetchTags(),
      ])
    },
  })
}
