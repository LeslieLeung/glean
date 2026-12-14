import { useState, useRef, useEffect } from 'react'
import type { FolderTreeNode, OPMLImportResponse, Subscription } from '@glean/types'
import { useTranslation } from '@glean/i18n'
import { toSafeExternalUrl } from '../../lib/html'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
  Input,
  Skeleton,
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectGroup,
  SelectItem,
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
  Switch,
  cn,
} from '@glean/ui'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Plus,
  Upload,
  Download,
  Pencil,
  Trash2,
  ExternalLink,
  X,
  Zap,
} from 'lucide-react'
import {
  useSubscriptions,
  useBatchUpdateSubscriptionAutomation,
  useDeleteSubscription,
  useImportOPML,
  useExportOPML,
} from '../../hooks/useSubscriptions'
import { useFolderStore } from '../../stores/folderStore'
import { AddFeedDialog, EditFeedDialog } from '../dialogs/AddFeedDialog'
import { OPMLImportResultDialog } from '../dialogs/OPMLImportResultDialog'
import { FeedRefreshButton } from '../FeedRefreshButton'
import { FeedHealth } from '../FeedHealth'
import { FeedIcon } from '../FeedIcon'
import { flattenFeedFolders } from '../../utils/feedFolders'
import { apiErrorMessage } from '../../utils/apiError'

const ALL = '__all__'
const FAILED = '__failed__'
const UNGROUPED = '__ungrouped__'
const MAX_AUTOMATION_SUBSCRIPTIONS = 500

function FolderBranch({
  nodes,
  selected,
  onSelect,
}: {
  nodes: FolderTreeNode[]
  selected: string
  onSelect: (id: string) => void
}) {
  const { t } = useTranslation('feeds')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  return (
    <ul className="flex min-w-0 flex-col gap-1">
      {nodes.map((node) => (
        <li key={node.id} className="min-w-0">
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                'text-muted-foreground hover:text-foreground min-w-0 flex-1 justify-start',
                selected === node.id &&
                  'bg-primary/10 text-primary hover:bg-primary/20 hover:text-primary'
              )}
              aria-current={selected === node.id ? 'page' : undefined}
              onClick={() => onSelect(node.id)}
              title={node.name}
            >
              <Folder data-icon="inline-start" />
              <span className="truncate">{node.name}</span>
            </Button>
            {!!node.children.length && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t(
                  collapsed.has(node.id) ? 'manager.expandFolder' : 'manager.collapseFolder',
                  { name: node.name }
                )}
                aria-expanded={!collapsed.has(node.id)}
                onClick={() =>
                  setCollapsed((old) => {
                    const next = new Set(old)
                    if (next.has(node.id)) next.delete(node.id)
                    else next.add(node.id)
                    return next
                  })
                }
              >
                {collapsed.has(node.id) ? <ChevronRight /> : <ChevronDown />}
              </Button>
            )}
          </div>
          {!collapsed.has(node.id) && !!node.children.length && (
            <div className="ml-3 border-l pl-1">
              <FolderBranch nodes={node.children} selected={selected} onSelect={onSelect} />
            </div>
          )}
        </li>
      ))}
    </ul>
  )
}

export function SubscriptionsTab() {
  const { t } = useTranslation('feeds')
  const {
    feedFolders,
    fetchFolders,
    error: folderError,
    loading: foldersLoading,
  } = useFolderStore()
  const remove = useDeleteSubscription()
  const batchAutomation = useBatchUpdateSubscriptionAutomation()
  const importOPML = useImportOPML()
  const exportOPML = useExportOPML()
  const [selected, setSelected] = useState(ALL)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [page, setPage] = useState(1)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<Subscription | null>(null)
  const [deleting, setDeleting] = useState<Subscription | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [showBatchAutomation, setShowBatchAutomation] = useState(false)
  const [batchAutoReadAds, setBatchAutoReadAds] = useState(true)
  const [automationResult, setAutomationResult] = useState<{ count: number; enabled: boolean }>()
  const [importResult, setImportResult] = useState<OPMLImportResponse | null>(null)
  const [operationError, setOperationError] = useState<string | null>(null)
  const [addedId, setAddedId] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const folders = flattenFeedFolders(feedFolders)
  const items = [
    { value: ALL, label: t('manager.allFeeds') },
    { value: FAILED, label: t('manager.failed') },
    { value: UNGROUPED, label: t('manager.ungrouped') },
    ...folders.map((folder) => ({ value: folder.id, label: folder.path })),
  ]
  const currentFolder = folders.find((folder) => folder.id === selected)
  const subscriptions = useSubscriptions({
    folder_id: currentFolder?.id ?? (selected === UNGROUPED ? null : undefined),
    failed_only: selected === FAILED,
    include_descendants: !!currentFolder,
    search: debouncedSearch,
    page,
    per_page: 10,
  })
  const data = subscriptions.data
  const visibleIds = (data?.items ?? []).map((subscription) => subscription.id)
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id))
  const selectedCount = selectedIds.size

  const selectSubscriptions = (ids: string[], checked: boolean) => {
    setSelectedIds((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  const applyAutomation = () => {
    const subscriptionIds = [...selectedIds]
    batchAutomation.mutate(
      { subscription_ids: subscriptionIds, auto_read_ads: batchAutoReadAds },
      {
        onSuccess: () => {
          setAutomationResult({ count: subscriptionIds.length, enabled: batchAutoReadAds })
          setShowBatchAutomation(false)
        },
      }
    )
  }

  const chooseFolder = (id: string) => {
    setSelected(id)
    setPage(1)
    setAddedId(null)
  }

  useEffect(() => {
    void fetchFolders('feed')
  }, [fetchFolders])
  useEffect(() => {
    const query = search.trim()
    if (query === debouncedSearch) return

    const timer = setTimeout(() => {
      setDebouncedSearch(query)
      setPage(1)
    }, 250)
    return () => clearTimeout(timer)
  }, [search, debouncedSearch])
  useEffect(() => {
    if (data && !subscriptions.isPlaceholderData && page > Math.max(1, data.total_pages))
      setPage(Math.max(1, data.total_pages))
  }, [data, page, subscriptions.isPlaceholderData])
  useEffect(() => {
    if (
      !foldersLoading &&
      !folderError &&
      selected !== ALL &&
      selected !== FAILED &&
      selected !== UNGROUPED &&
      !currentFolder
    ) {
      setSelected(ALL)
      setPage(1)
    }
  }, [foldersLoading, folderError, selected, currentFolder])

  const importFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    setOperationError(null)
    try {
      setImportResult(await importOPML.mutateAsync(file))
      await fetchFolders('feed')
    } catch (error) {
      setOperationError(apiErrorMessage(error))
    }
  }
  const confirmDelete = async () => {
    if (!deleting || remove.isPending) return
    setOperationError(null)
    try {
      await remove.mutateAsync(deleting.id)
      selectSubscriptions([deleting.id], false)
      setDeleting(null)
    } catch (error) {
      setOperationError(apiErrorMessage(error))
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-4 pb-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input
          aria-label={t('manager.search')}
          placeholder={t('manager.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full sm:max-w-64"
        />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus data-icon="inline-start" />
            {t('actions.addFeed')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={importOPML.isPending}
            onClick={() => fileInput.current?.click()}
          >
            <Upload data-icon="inline-start" />
            {t(importOPML.isPending ? 'states.importing' : 'actions.importOPML')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={exportOPML.isPending}
            onClick={() =>
              exportOPML.mutate(undefined, {
                onError: (error) => setOperationError(apiErrorMessage(error)),
              })
            }
          >
            <Download data-icon="inline-start" />
            {t('actions.exportOPML')}
          </Button>
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept=".opml,.xml"
        onChange={importFile}
        className="hidden"
      />
      {operationError && (
        <Alert variant="error">
          <AlertDescription>{operationError}</AlertDescription>
        </Alert>
      )}
      <div className="grid min-w-0 gap-5 lg:grid-cols-[180px_minmax(0,1fr)]">
        <nav
          aria-label={t('manager.folders')}
          className="hidden min-w-0 flex-col gap-1 border-r pr-3 lg:flex"
        >
          {items.slice(0, 3).map((item) => (
            <div key={item.value} className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  'text-muted-foreground hover:text-foreground min-w-0 flex-1 justify-start',
                  selected === item.value &&
                    'bg-primary/10 text-primary hover:bg-primary/20 hover:text-primary'
                )}
                aria-current={selected === item.value ? 'page' : undefined}
                onClick={() => chooseFolder(item.value)}
              >
                {item.value === UNGROUPED && <Folder data-icon="inline-start" />}
                <span className="truncate">{item.label}</span>
              </Button>
            </div>
          ))}
          {folderError ? (
            <Alert variant="error">
              <AlertDescription>
                {t('manager.folderLoadFailed')}
                <Button
                  variant="ghost"
                  onClick={() => {
                    void fetchFolders('feed')
                  }}
                >
                  {t('manager.retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <FolderBranch nodes={feedFolders} selected={selected} onSelect={chooseFolder} />
          )}
        </nav>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="lg:hidden">
            <Select
              items={items}
              value={selected}
              onValueChange={(value) => {
                if (value) chooseFolder(value)
              }}
            >
              <SelectTrigger aria-label={t('manager.folders')}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectGroup>
                  {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectPopup>
            </Select>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium">
              {currentFolder?.path || items.find((item) => item.value === selected)?.label}
            </span>
            <span className="text-muted-foreground text-xs">
              {currentFolder && `${t('manager.includesChildren')} · `}
              {t('subscription.count', { count: data?.total ?? 0 })}
            </span>
          </div>
          {(selectedCount > 0 || (visibleIds.length > 0 && !subscriptions.isPlaceholderData)) && (
            <div className="flex flex-wrap items-center gap-2">
              {visibleIds.length > 0 && !subscriptions.isPlaceholderData && (
                <label className="text-muted-foreground flex items-center gap-2 pl-4 text-sm">
                  <Checkbox
                    aria-label={t('automations.selectPage')}
                    checked={allVisibleSelected}
                    indeterminate={
                      !allVisibleSelected && visibleIds.some((id) => selectedIds.has(id))
                    }
                    onCheckedChange={(checked) => selectSubscriptions(visibleIds, checked)}
                  />
                  {t('automations.selectPage')}
                </label>
              )}
              {selectedCount > 0 && (
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('manageSubscriptions.clearSelection', { count: selectedCount })}
                    onClick={() => setSelectedIds(new Set())}
                  >
                    {t('automations.selected', { count: selectedCount })}
                    <X data-icon="inline-end" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      batchAutomation.reset()
                      setAutomationResult(undefined)
                      setBatchAutoReadAds(true)
                      setShowBatchAutomation(true)
                    }}
                  >
                    <Zap data-icon="inline-start" />
                    {t('automations.batchAction')}
                  </Button>
                </div>
              )}
            </div>
          )}
          {automationResult && (
            <p role="status" className="text-muted-foreground text-sm">
              {t(
                automationResult.enabled
                  ? 'automations.enabledResult'
                  : 'automations.disabledResult',
                { count: automationResult.count }
              )}
            </p>
          )}
          <div className="min-w-0 rounded-lg border" aria-busy={subscriptions.isFetching}>
            {subscriptions.isLoading || subscriptions.isPlaceholderData ? (
              <div className="flex flex-col gap-6 p-4">
                {[1, 2, 3].map((id) => (
                  <div key={id} className="flex flex-col gap-2">
                    <Skeleton className="h-5 w-2/3" />
                    <Skeleton className="h-4 w-1/2" />
                  </div>
                ))}
              </div>
            ) : subscriptions.error ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t('manager.loadFailed')}</EmptyTitle>
                </EmptyHeader>
                <Button
                  variant="outline"
                  onClick={() => {
                    void subscriptions.refetch()
                  }}
                >
                  {t('manager.retry')}
                </Button>
              </Empty>
            ) : data?.items.length ? (
              <ul className="divide-y">
                {data.items.map((subscription) => (
                  <li
                    key={subscription.id}
                    className={cn(
                      'flex min-w-0 flex-wrap justify-between gap-3 p-4',
                      addedId === subscription.id && 'bg-accent'
                    )}
                  >
                    <div className="flex min-w-0 flex-1 gap-3">
                      <Checkbox
                        className="mt-1.5"
                        aria-label={t('automations.selectSubscription', {
                          title:
                            subscription.custom_title ||
                            subscription.feed.title ||
                            subscription.feed.url,
                        })}
                        checked={selectedIds.has(subscription.id)}
                        onCheckedChange={(checked) =>
                          selectSubscriptions([subscription.id], checked)
                        }
                      />
                      <FeedIcon
                        src={subscription.feed.icon_url}
                        sourceType={subscription.feed.source_type}
                        className="mt-1 size-5 rounded"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="truncate font-medium"
                            title={
                              subscription.custom_title ||
                              subscription.feed.title ||
                              subscription.feed.url
                            }
                          >
                            {subscription.custom_title ||
                              subscription.feed.title ||
                              t('manager.untitled')}
                          </span>
                          {subscription.auto_read_ads && (
                            <span
                              className="text-muted-foreground shrink-0"
                              role="img"
                              aria-label={t('automations.autoReadAds')}
                              title={t('automations.autoReadAds')}
                            >
                              <Zap className="size-3.5" />
                            </span>
                          )}
                          {subscription.feed.source_type === 'virtual' && (
                            <Badge variant="secondary" size="sm" className="shrink-0">
                              {t('dialogs.editFeed.virtualBadge')}
                            </Badge>
                          )}
                        </div>
                        {toSafeExternalUrl(subscription.feed.url) ? (
                          <a
                            href={toSafeExternalUrl(subscription.feed.url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs"
                            title={subscription.feed.url}
                          >
                            <span className="truncate">{subscription.feed.url}</span>
                            <ExternalLink className="size-3 shrink-0" />
                          </a>
                        ) : (
                          <span
                            className="text-muted-foreground truncate text-xs"
                            title={subscription.feed.url}
                          >
                            {subscription.feed.url}
                          </span>
                        )}
                        <span className="text-muted-foreground text-xs">
                          {folders.find((folder) => folder.id === subscription.folder_id)?.path ||
                            t('manager.ungrouped')}
                        </span>
                        {subscription.feed.source_type !== 'virtual' && (
                          <FeedHealth feed={subscription.feed} />
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-start gap-1">
                      {subscription.feed.source_type !== 'virtual' && (
                        <FeedRefreshButton subscriptionId={subscription.id} />
                      )}
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('common.edit')}
                        onClick={() => setEditing(subscription)}
                      >
                        <Pencil />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('dialogs.unsubscribe.unsubscribe')}
                        onClick={() => {
                          setOperationError(null)
                          setDeleting(subscription)
                        }}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    {t(
                      debouncedSearch
                        ? 'manageSubscriptions.noMatchingSubscriptions'
                        : selected === FAILED
                          ? 'manager.noFailedFeeds'
                          : selected === ALL
                            ? 'manageSubscriptions.noSubscriptionsYet'
                            : 'manager.emptyFolder'
                    )}
                  </EmptyTitle>
                  <EmptyDescription>
                    {t(
                      debouncedSearch
                        ? 'manageSubscriptions.tryDifferentSearch'
                        : selected === FAILED
                          ? 'manager.noFailedFeedsDescription'
                          : 'empty.addFirst'
                    )}
                  </EmptyDescription>
                </EmptyHeader>
                {debouncedSearch ? (
                  <Button variant="outline" onClick={() => setSearch('')}>
                    {t('manager.clearSearch')}
                  </Button>
                ) : selected !== FAILED ? (
                  <Button onClick={() => setAdding(true)}>{t('actions.addFeed')}</Button>
                ) : null}
              </Empty>
            )}
          </div>
          {!!data?.total && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t('manager.page', { page, total: Math.max(1, data.total_pages) })}
              </span>
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={page <= 1 || subscriptions.isFetching}
                  onClick={() => setPage(page - 1)}
                >
                  {t('manageSubscriptions.previousPage')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={page >= data.total_pages || subscriptions.isFetching}
                  onClick={() => setPage(page + 1)}
                >
                  {t('manageSubscriptions.nextPage')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
      {adding && (
        <AddFeedDialog
          defaultFolderId={currentFolder?.id ?? null}
          onClose={() => setAdding(false)}
          onAdded={(subscription) => {
            setSelected(subscription.folder_id ?? UNGROUPED)
            setSearch('')
            setDebouncedSearch('')
            setPage(1)
            setAddedId(subscription.id)
          }}
        />
      )}
      {editing && <EditFeedDialog subscription={editing} onClose={() => setEditing(null)} />}
      <OPMLImportResultDialog result={importResult} onClose={() => setImportResult(null)} />
      <Dialog
        open={showBatchAutomation}
        onOpenChange={(open) => {
          if (!batchAutomation.isPending) setShowBatchAutomation(open)
        }}
      >
        <DialogPopup showCloseButton={!batchAutomation.isPending}>
          <DialogHeader>
            <DialogTitle>{t('automations.batchAction')}</DialogTitle>
            <DialogDescription>
              {selectedCount > MAX_AUTOMATION_SUBSCRIPTIONS
                ? t('automations.batchLimit', { count: MAX_AUTOMATION_SUBSCRIPTIONS })
                : t('automations.batchDescription', { count: selectedCount })}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <span id="batch-auto-read-ads-label" className="text-sm font-medium">
                {t('automations.autoReadAds')}
              </span>
              <Switch
                aria-labelledby="batch-auto-read-ads-label"
                checked={batchAutoReadAds}
                onCheckedChange={setBatchAutoReadAds}
                disabled={batchAutomation.isPending}
              />
            </div>
            {batchAutomation.isError && (
              <Alert variant="error">
                <AlertDescription>{apiErrorMessage(batchAutomation.error)}</AlertDescription>
              </Alert>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setShowBatchAutomation(false)}
              disabled={batchAutomation.isPending}
            >
              {t('common.cancel')}
            </Button>
            <Button
              onClick={applyAutomation}
              disabled={
                batchAutomation.isPending ||
                selectedCount === 0 ||
                selectedCount > MAX_AUTOMATION_SUBSCRIPTIONS
              }
            >
              {batchAutomation.isPending ? t('common.saving') : t('automations.apply')}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <AlertDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null)
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('dialogs.unsubscribe.title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('dialogs.unsubscribe.message')} {deleting?.custom_title || deleting?.feed.title}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {operationError && (
            <Alert variant="error">
              <AlertDescription>{operationError}</AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <Button variant="ghost" disabled={remove.isPending} onClick={() => setDeleting(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                void confirmDelete()
              }}
            >
              {t('dialogs.unsubscribe.unsubscribe')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  )
}
