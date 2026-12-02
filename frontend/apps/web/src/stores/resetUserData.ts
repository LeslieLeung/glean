import { useBookmarkStore } from './bookmarkStore'
import { useFolderStore } from './folderStore'
import { useTagStore } from './tagStore'

export function resetUserData() {
  useBookmarkStore.getState().reset()
  useFolderStore.getState().reset()
  useTagStore.getState().reset()
}
