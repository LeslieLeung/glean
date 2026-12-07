import { BookmarkFeedback } from './BookmarkFeedback'
import { Link, Outlet, useNavigate, useLocation, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { useState, useEffect, useRef, useMemo } from 'react'
import { ChevronLeft, Menu as MenuIcon, X } from 'lucide-react'
import { useTranslation } from '@glean/i18n'
import { getDesktopBridge } from '@glean/api-client'
import {
  buttonVariants,
  cn,
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from '@glean/ui'
import type { Subscription, TagWithCounts, FolderTreeNode } from '@glean/types'
import { useAuthStore } from '../stores/authStore'
import { resetUserData } from '../stores/resetUserData'
import { useFolderStore } from '../stores/folderStore'
import { useTagStore } from '../stores/tagStore'
import { useDesktopUpdateStore } from '../stores/desktopUpdateStore'
import {
  useAllSubscriptions,
  useRefreshAllFeeds,
  useImportOPML,
  useExportOPML,
  clearSubscriptionCache,
} from '../hooks/useSubscriptions'
import { SidebarFeedsSection } from './sidebar/SidebarFeedsSection'
import { SidebarBookmarksSection } from './sidebar/SidebarBookmarksSection'
import { SidebarTagsSection } from './sidebar/SidebarTagsSection'
import { SidebarUserSection } from './sidebar/SidebarUserSection'
import { OPMLImportResultDialog } from './dialogs/OPMLImportResultDialog'
import type { OPMLImportResponse } from '@glean/types'
import { AddFeedDialog } from './dialogs/AddFeedDialog'
import { CreateFolderDialog } from './dialogs/CreateFolderDialog'
import { CreateTagDialog } from './dialogs/CreateTagDialog'
import { EditTagDialog } from './dialogs/EditTagDialog'
import { DeleteTagDialog } from './dialogs/DeleteTagDialog'
import { LogoutConfirmDialog } from './dialogs/LogoutConfirmDialog'

/**
 * Main application layout.
 *
 * Provides navigation sidebar and header for authenticated pages.
 * Includes integrated feed list for unified navigation experience.
 */
// Constants for sidebar resize
const SIDEBAR_MIN_WIDTH = 200
const SIDEBAR_MAX_WIDTH = 400
const SIDEBAR_DEFAULT_WIDTH = 256
const SIDEBAR_COLLAPSED_WIDTH = 72
const SIDEBAR_STORAGE_KEY = 'glean-sidebar-width'

export function Layout() {
  const { t } = useTranslation('feeds')
  const { user, logout } = useAuthStore()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const [isSidebarOpen, setIsSidebarOpen] = useState(true)
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false)

  // Fetch all subscriptions for sidebar (with ETag-based caching)
  const { data: subscriptions = [] } = useAllSubscriptions()

  // Detect if running on macOS desktop shell (for overlay traffic lights)
  const [isMacDesktop, setIsMacDesktop] = useState(false)
  const initializeDesktopUpdates = useDesktopUpdateStore((store) => store.initialize)
  const checkDesktopUpdates = useDesktopUpdateStore((store) => store.checkForUpdates)
  const desktopUpdateStatus = useDesktopUpdateStore((store) => store.status)
  const hasDesktopUpdate = Boolean(getDesktopBridge()) && desktopUpdateStatus === 'available'

  useEffect(() => {
    const checkPlatform = async () => {
      const bridge = getDesktopBridge()
      if (bridge) {
        try {
          const platformInfo = await bridge.getPlatform()
          setIsMacDesktop(platformInfo.platform === 'darwin')
        } catch (error) {
          console.error('Failed to get platform info:', error)
        }
      }
    }
    void checkPlatform()
  }, [])

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) {
      return undefined
    }
    void initializeDesktopUpdates({ backgroundCheck: true })
    const unsubscribeMenu =
      bridge.onOpenUpdatesSettings?.(() => {
        navigate('/settings?section=updates')
        void checkDesktopUpdates()
      }) ?? (() => {})

    return () => {
      unsubscribeMenu()
    }
  }, [initializeDesktopUpdates, checkDesktopUpdates, navigate])

  // Sidebar resize state
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem(SIDEBAR_STORAGE_KEY)
    return saved ? Number.parseInt(saved, 10) : SIDEBAR_DEFAULT_WIDTH
  })
  const [isResizing, setIsResizing] = useState(false)
  const sidebarRef = useRef<HTMLElement>(null)

  // Folder state
  const { feedFolders, bookmarkFolders, fetchFolders, createFolder, updateFolder, deleteFolder } =
    useFolderStore()
  const { tags, fetchTags, createTag, updateTag, deleteTag } = useTagStore()
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set())
  const [expandedBookmarkFolders, setExpandedBookmarkFolders] = useState<Set<string>>(new Set())
  const [isFeedsSectionExpanded, setIsFeedsSectionExpanded] = useState(true)
  const [isBookmarkSectionExpanded, setIsBookmarkSectionExpanded] = useState(true)
  const [isTagSectionExpanded, setIsTagSectionExpanded] = useState(true)
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [isCreatingFolder, setIsCreatingFolder] = useState(false)
  const [createFolderParentId, setCreateFolderParentId] = useState<string | null>(null)
  const [createFolderType, setCreateFolderType] = useState<'feed' | 'bookmark'>('feed')

  // Tag management
  const [showCreateTagDialog, setShowCreateTagDialog] = useState(false)
  const [editingTag, setEditingTag] = useState<TagWithCounts | null>(null)
  const [deleteConfirmTag, setDeleteConfirmTag] = useState<TagWithCounts | null>(null)
  const [isDeletingTag, setIsDeletingTag] = useState(false)

  // Add Feed dialog state
  const [showAddFeedDialog, setShowAddFeedDialog] = useState(false)

  // Drag and drop state
  const [draggedFeed, setDraggedFeed] = useState<Subscription | null>(null)
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null)

  // OPML Import/Export state
  const importMutation = useImportOPML()
  const exportMutation = useExportOPML()
  const refreshAllMutation = useRefreshAllFeeds()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [fileInputKey, setFileInputKey] = useState(0)
  const [importResult, setImportResult] = useState<OPMLImportResponse | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false)

  const currentFeedId = searchParams.get('feed') || undefined
  const currentFolderId = searchParams.get('folder') || undefined
  const currentView = searchParams.get('view') || undefined
  const isReaderPage = location.pathname === '/reader'
  const isSmartView = isReaderPage && currentView === 'smart'
  const isBookmarksPage = location.pathname === '/bookmarks'
  const currentBookmarkFolderId = isBookmarksPage ? searchParams.get('folder') : undefined
  const currentBookmarkTagId = isBookmarksPage ? searchParams.get('tag') : undefined

  // Fetch folders and tags on mount
  useEffect(() => {
    fetchFolders('feed')
    fetchFolders('bookmark')
    fetchTags()
  }, [fetchFolders, fetchTags])

  // Refresh all data when user logs in
  useEffect(() => {
    if (user) {
      clearSubscriptionCache()
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] })
      fetchFolders('feed')
      fetchFolders('bookmark')
      fetchTags()
    }
  }, [user?.id, user, queryClient, fetchFolders, fetchTags])

  // Handle sidebar resize
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizing) return

      const newWidth = e.clientX
      if (newWidth >= SIDEBAR_MIN_WIDTH && newWidth <= SIDEBAR_MAX_WIDTH) {
        setSidebarWidth(newWidth)
      }
    }

    const handleMouseUp = () => {
      if (isResizing) {
        setIsResizing(false)
        localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarWidth.toString())
      }
    }

    if (isResizing) {
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    }

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [isResizing, sidebarWidth])

  const handleResizeStart = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsResizing(true)
  }

  const handleLogout = async () => {
    await logout()
    resetUserData()
    queryClient.clear()
    clearSubscriptionCache()
    navigate('/login')
  }

  const handleFeedSelect = (feedId?: string, folderId?: string) => {
    if (folderId) {
      navigate(`/reader?folder=${folderId}`)
    } else if (feedId) {
      navigate(`/reader?feed=${feedId}`)
    } else {
      navigate('/reader')
    }
  }

  const handleSmartViewSelect = () => {
    navigate('/reader?view=smart')
  }

  const toggleFolder = (folderId: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) {
        next.delete(folderId)
      } else {
        next.add(folderId)
      }
      return next
    })
  }

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return

    setIsCreatingFolder(true)
    try {
      await createFolder({
        name: newFolderName.trim(),
        type: createFolderType,
        parent_id: createFolderParentId,
      })
      setNewFolderName('')
      setIsCreateFolderOpen(false)
      setCreateFolderParentId(null)
    } finally {
      setIsCreatingFolder(false)
    }
  }

  const openCreateFolderDialog = (
    parentId: string | null = null,
    type: 'feed' | 'bookmark' = 'feed'
  ) => {
    setCreateFolderParentId(parentId)
    setCreateFolderType(type)
    setIsCreateFolderOpen(true)
  }

  const handleBookmarkFolderSelect = (folderId?: string) => {
    const next = new URLSearchParams(isBookmarksPage ? location.search : '')
    next.delete('item')
    next.delete('page')
    if (folderId) next.set('folder', folderId)
    else {
      next.delete('folder')
      next.delete('tag')
    }
    navigate(`/bookmarks?${next}`)
  }

  const handleTagSelect = (tagId?: string) => {
    const next = new URLSearchParams(isBookmarksPage ? location.search : '')
    next.delete('item')
    next.delete('page')
    if (!tagId) next.delete('tag')
    else if (next.getAll('tag').includes(tagId)) next.delete('tag', tagId)
    else next.append('tag', tagId)
    navigate(`/bookmarks?${next}`)
  }

  const toggleBookmarkFolder = (folderId: string) => {
    setExpandedBookmarkFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) {
        next.delete(folderId)
      } else {
        next.add(folderId)
      }
      return next
    })
  }

  const handleDeleteTagConfirm = async () => {
    if (!deleteConfirmTag) return
    setIsDeletingTag(true)
    try {
      await deleteTag(deleteConfirmTag.id)
      setDeleteConfirmTag(null)
    } finally {
      setIsDeletingTag(false)
    }
  }

  const handleImportClick = () => {
    fileInputRef.current?.click()
  }

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''

    try {
      const result = await importMutation.mutateAsync(file)
      setImportResult(result)
      setFileInputKey((prev) => prev + 1)
      fetchFolders('feed')
    } catch (err) {
      setImportError((err as Error).message)
    }
  }

  const handleExport = () => {
    exportMutation.mutate()
  }

  const subscriptionsByFolder = subscriptions.reduce<Record<string, Subscription[]>>((acc, sub) => {
    const key = sub.folder_id || '__ungrouped__'
    if (!acc[key]) acc[key] = []
    acc[key].push(sub)
    return acc
  }, {})

  const ungroupedSubscriptions = subscriptionsByFolder['__ungrouped__'] || []

  // Calculate mobile header title based on current route and params
  const mobileHeaderTitle = useMemo(() => {
    // Only apply to /reader route
    if (!location.pathname.includes('/reader')) {
      return 'Glean'
    }

    const feedId = searchParams.get('feed')
    const folderId = searchParams.get('folder')

    // Priority: folder > feed > default
    if (folderId) {
      const findFolder = (folders: FolderTreeNode[], id: string): FolderTreeNode | null => {
        for (const folder of folders) {
          if (folder.id === id) return folder
          if (folder.children.length > 0) {
            const found = findFolder(folder.children, id)
            if (found) return found
          }
        }
        return null
      }
      const folder = findFolder(feedFolders, folderId)
      if (folder) return folder.name
    }

    if (feedId) {
      const subscription = subscriptions.find((sub) => sub.feed_id === feedId)
      if (subscription) {
        return subscription.custom_title || subscription.feed.title || 'Glean'
      }
    }

    return 'Glean'
  }, [location.pathname, searchParams, feedFolders, subscriptions])

  // Close mobile sidebar on navigation
  const searchParamsString = searchParams.toString()
  useEffect(() => {
    setIsMobileSidebarOpen(false)
  }, [location.pathname, searchParamsString])

  // Listen for custom event to open mobile sidebar from ArticleReader
  useEffect(() => {
    const handleOpenSidebar = () => {
      setIsMobileSidebarOpen(true)
    }
    window.addEventListener('openMobileSidebar', handleOpenSidebar)
    return () => {
      window.removeEventListener('openMobileSidebar', handleOpenSidebar)
    }
  }, [])

  return (
    <div
      className="app-shell bg-sky-soft relative flex h-screen flex-col overflow-hidden supports-[height:100dvh]:h-dvh md:flex-row"
      data-mac-electron={isMacDesktop ? '' : undefined}
    >
      <header className="app-mobile-header border-border bg-reader-toolbar flex h-14 shrink-0 items-center justify-between gap-2 border-b px-4 md:hidden">
        <button
          onClick={() => setIsMobileSidebarOpen(true)}
          className="text-muted-foreground hover:bg-accent hover:text-foreground flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors"
          aria-label="Open sidebar"
        >
          <MenuIcon className="h-5 w-5" />
        </button>
        <Link to="/" className="flex min-w-0 items-center gap-2">
          <img
            src={`${import.meta.env.BASE_URL}glean-logo.png`}
            alt=""
            className="size-8 shrink-0"
          />
          <span className="font-display text-foreground min-w-0 flex-1 truncate text-lg font-bold">
            {mobileHeaderTitle}
          </span>
        </Link>
        <div className="w-10 shrink-0" />
      </header>

      {/* Mobile Sidebar Overlay */}
      <button
        type="button"
        aria-label="Close sidebar"
        inert={!isMobileSidebarOpen}
        className={`bg-background/80 absolute inset-0 z-40 backdrop-blur-sm transition-opacity duration-300 md:hidden ${
          isMobileSidebarOpen ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        onClick={() => setIsMobileSidebarOpen(false)}
      />

      {/* Sidebar */}
      <aside
        ref={sidebarRef}
        className={`app-sidebar border-sidebar-border bg-sky morning-haze:bg-sky-soft md:morning-haze:bg-none md:morning-haze:bg-transparent absolute inset-y-0 left-0 z-50 flex max-w-full flex-col border-r transition-[translate] duration-300 ease-out md:relative md:z-10 ${isMobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'} md:translate-x-0 ${isResizing ? 'sidebar-no-transition' : 'sidebar-transition'} `}
        style={{
          width: (() => {
            if (isMobileSidebarOpen) return '288px'
            if (isSidebarOpen) return `${sidebarWidth}px`
            return `${SIDEBAR_COLLAPSED_WIDTH}px`
          })(),
        }}
      >
        {/* Logo */}
        <div
          data-tauri-drag-region={isMacDesktop ? '' : undefined}
          className={cn(
            'border-border flex items-center justify-between border-b p-2',
            isSidebarOpen
              ? 'md:gap-2 md:p-4'
              : 'md:flex-col md:justify-center md:gap-2 md:px-2 md:py-3',
            isMacDesktop && 'md:pt-12'
          )}
        >
          <Link
            to="/"
            aria-label="Glean"
            className="flex min-w-0 items-center gap-2 overflow-hidden md:gap-3"
          >
            <img
              src={`${import.meta.env.BASE_URL}glean-logo.png`}
              alt=""
              className="size-7 shrink-0 md:size-9"
            />
            {(isSidebarOpen || isMobileSidebarOpen) && (
              <span className="font-display text-foreground truncate text-base font-bold md:text-xl">
                Glean
              </span>
            )}
          </Link>
          {/* Toggle button - desktop only */}
          <button
            type="button"
            onClick={() => setIsSidebarOpen(!isSidebarOpen)}
            className="touch-target-none border-border bg-card text-muted-foreground morning-haze:bg-reader-track hover:bg-accent hover:text-foreground hidden h-6 w-6 shrink-0 items-center justify-center rounded-full border shadow-sm transition-colors md:flex"
            aria-label={isSidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
          >
            <ChevronLeft
              className={`h-4 w-4 transition-transform ${isSidebarOpen ? '' : 'rotate-180'}`}
            />
          </button>
          {/* Mobile close button */}
          <button
            type="button"
            onClick={() => setIsMobileSidebarOpen(false)}
            className="text-muted-foreground hover:bg-accent hover:text-foreground flex h-7 w-7 items-center justify-center rounded-lg transition-colors md:hidden"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Resize handle - desktop only, when sidebar is expanded */}
        {isSidebarOpen && (
          <button
            type="button"
            aria-label="Resize sidebar"
            className="absolute top-0 -right-1 bottom-0 hidden w-2 cursor-col-resize border-none bg-transparent p-0 md:block"
            onMouseDown={handleResizeStart}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                setSidebarWidth((prev) => Math.max(SIDEBAR_MIN_WIDTH, prev - 10))
              } else if (e.key === 'ArrowRight') {
                setSidebarWidth((prev) => Math.min(SIDEBAR_MAX_WIDTH, prev + 10))
              }
            }}
          >
            <div
              className={`absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors ${
                isResizing ? 'bg-primary' : 'hover:bg-border bg-transparent'
              }`}
            />
          </button>
        )}

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto p-1.5 md:p-3">
          <SidebarFeedsSection
            isSidebarOpen={isSidebarOpen}
            isMobileSidebarOpen={isMobileSidebarOpen}
            isFeedsSectionExpanded={isFeedsSectionExpanded}
            onToggleFeedsSection={() => setIsFeedsSectionExpanded((prev) => !prev)}
            onAddFeed={() => setShowAddFeedDialog(true)}
            onCreateFolder={(parentId) => openCreateFolderDialog(parentId, 'feed')}
            onRefreshAll={() => refreshAllMutation.mutate()}
            refreshAllPending={refreshAllMutation.isPending}
            onImportOPML={handleImportClick}
            importPending={importMutation.isPending}
            onExportOPML={handleExport}
            exportPending={exportMutation.isPending}
            onFeedSelect={handleFeedSelect}
            onSmartViewSelect={handleSmartViewSelect}
            isSmartView={isSmartView}
            isReaderPage={isReaderPage}
            currentFeedId={currentFeedId}
            currentFolderId={currentFolderId}
            feedFolders={feedFolders}
            subscriptionsByFolder={subscriptionsByFolder}
            ungroupedSubscriptions={ungroupedSubscriptions}
            expandedFolders={expandedFolders}
            toggleFolder={toggleFolder}
            draggedFeed={draggedFeed}
            setDraggedFeed={setDraggedFeed}
            dragOverFolderId={dragOverFolderId}
            setDragOverFolderId={setDragOverFolderId}
          />

          <div className="border-border my-1.5 border-t md:my-3" />

          <SidebarBookmarksSection
            isSidebarOpen={isSidebarOpen}
            isMobileSidebarOpen={isMobileSidebarOpen}
            isBookmarkSectionExpanded={isBookmarkSectionExpanded}
            onToggleBookmarkSection={() => setIsBookmarkSectionExpanded((prev) => !prev)}
            onCreateFolder={(parentId) => openCreateFolderDialog(parentId, 'bookmark')}
            onSelectFolder={handleBookmarkFolderSelect}
            isBookmarksPage={isBookmarksPage}
            currentBookmarkFolderId={currentBookmarkFolderId || undefined}
            currentBookmarkTagId={currentBookmarkTagId || undefined}
            bookmarkFolders={bookmarkFolders}
            expandedBookmarkFolders={expandedBookmarkFolders}
            toggleBookmarkFolder={toggleBookmarkFolder}
            onRenameFolder={updateFolder}
            onDeleteFolder={deleteFolder}
          />

          <div className="border-border my-1.5 border-t md:my-3" />

          <SidebarTagsSection
            isSidebarOpen={isSidebarOpen}
            isMobileSidebarOpen={isMobileSidebarOpen}
            isTagSectionExpanded={isTagSectionExpanded}
            onToggleTagSection={() => setIsTagSectionExpanded((prev) => !prev)}
            tags={tags}
            currentBookmarkTagId={currentBookmarkTagId || undefined}
            onSelectTag={handleTagSelect}
            onCreateTag={() => setShowCreateTagDialog(true)}
            onEditTag={(tag) => setEditingTag(tag)}
            onDeleteTag={(tag) => setDeleteConfirmTag(tag)}
          />
        </nav>

        <SidebarUserSection
          user={user}
          isSidebarOpen={isSidebarOpen}
          isMobileSidebarOpen={isMobileSidebarOpen}
          isSettingsActive={location.pathname === '/settings'}
          hasUpdateAvailable={hasDesktopUpdate}
          onLogoutClick={() => setShowLogoutConfirm(true)}
        />
      </aside>

      {/* Main content */}
      <main className="min-h-0 min-w-0 flex-1 overflow-auto">
        <div key={location.pathname} className="page-transition h-full">
          <Outlet />
          <BookmarkFeedback />
        </div>
      </main>

      <CreateFolderDialog
        open={isCreateFolderOpen}
        parentId={createFolderParentId}
        type={createFolderType}
        name={newFolderName}
        isSubmitting={isCreatingFolder}
        onNameChange={setNewFolderName}
        onSubmit={handleCreateFolder}
        onOpenChange={(open) => {
          setIsCreateFolderOpen(open)
          if (!open) {
            setCreateFolderParentId(null)
          }
        }}
      />

      {showAddFeedDialog && (
        <AddFeedDialog
          defaultFolderId={isReaderPage ? currentFolderId : undefined}
          onClose={() => setShowAddFeedDialog(false)}
        />
      )}

      {/* Hidden file input for OPML import */}
      <input
        ref={fileInputRef}
        key={fileInputKey}
        type="file"
        accept=".opml,.xml"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Import result dialog */}
      <OPMLImportResultDialog result={importResult} onClose={() => setImportResult(null)} />

      {/* Import error dialog */}
      <AlertDialog open={!!importError} onOpenChange={() => setImportError(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('opml.importFailed')}</AlertDialogTitle>
            <AlertDialogDescription>{importError}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose className={buttonVariants()}>{t('common.ok')}</AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <CreateTagDialog
        open={showCreateTagDialog}
        onOpenChange={setShowCreateTagDialog}
        onSubmit={async (data) => {
          await createTag(data)
          setShowCreateTagDialog(false)
        }}
      />

      <EditTagDialog
        open={!!editingTag}
        onOpenChange={(open) => !open && setEditingTag(null)}
        tag={editingTag}
        onSubmit={async (data) => {
          if (editingTag && data.name) {
            await updateTag(editingTag.id, { name: data.name, color: data.color })
            setEditingTag(null)
          }
        }}
      />

      <DeleteTagDialog
        open={!!deleteConfirmTag}
        tag={deleteConfirmTag}
        isDeleting={isDeletingTag}
        onConfirm={handleDeleteTagConfirm}
        onOpenChange={(open) => {
          if (!open) setDeleteConfirmTag(null)
        }}
      />

      <LogoutConfirmDialog
        open={showLogoutConfirm}
        onOpenChange={setShowLogoutConfirm}
        onConfirm={handleLogout}
      />
    </div>
  )
}
