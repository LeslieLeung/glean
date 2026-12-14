import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { feedService } from '@glean/api-client'
import type {
  ArticleFetchOptions,
  ArticleFetchRuleUpdate,
  Subscription,
  ValidateFeedResponse,
} from '@glean/types'
import { useTranslation } from '@glean/i18n'
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
  Field,
  FieldLabel,
  FieldDescription,
  Fieldset,
  Input,
  Textarea,
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectGroup,
  SelectItem,
  Switch,
  Tabs,
  TabsList,
  TabsTab,
} from '@glean/ui'
import { AlertCircle, Bot, Check, Copy, Loader2, Rss } from 'lucide-react'
import {
  useCreateVirtualFeed,
  useDiscoverFeed,
  useUpdateSubscription,
  useUpdateVirtualFeed,
} from '../../hooks/useSubscriptions'
import { useContentCategories } from '../../hooks/useEntries'
import { useFolderStore } from '../../stores/folderStore'
import { useServerConfigStore } from '../../stores/serverConfigStore'
import { flattenFeedFolders } from '../../utils/feedFolders'
import { apiErrorMessage } from '../../utils/apiError'

interface FeedDialogProps {
  onClose: () => void
  subscription?: Subscription
  defaultFolderId?: string | null
  onAdded?: (subscription: Subscription) => void
}

export function AddFeedDialog(props: Omit<FeedDialogProps, 'subscription'>) {
  return <FeedDialog {...props} />
}

export function EditFeedDialog(props: FeedDialogProps & { subscription: Subscription }) {
  return <FeedDialog key={props.subscription.id} {...props} />
}

function FeedSettingsSection({
  title,
  open,
  children,
}: {
  title: string
  open?: boolean
  children: ReactNode
}) {
  return (
    <details open={open} className="rounded-lg border px-3 py-2">
      <summary className="cursor-pointer text-sm font-medium">{title}</summary>
      <div className="mt-3 grid gap-3">{children}</div>
    </details>
  )
}

function FeedDialog({ onClose, subscription, defaultFolderId = null, onAdded }: FeedDialogProps) {
  const { t } = useTranslation('feeds')
  const id = useId()
  const { feedFolders, fetchFolders } = useFolderStore()
  const submitLock = useRef(false)
  const isEditingVirtual = subscription?.feed.source_type === 'virtual'
  const [addMode, setAddMode] = useState<'rss' | 'virtual'>('rss')
  const isVirtualForm = subscription ? isEditingVirtual : addMode === 'virtual'

  // RSS form state
  const [url, setUrl] = useState('')
  const [customTitle, setCustomTitle] = useState(subscription?.custom_title || '')
  const [folderId, setFolderId] = useState(subscription?.folder_id ?? defaultFolderId)
  const [autoReadAds, setAutoReadAds] = useState<boolean>()
  const contentCategories = useContentCategories(!!subscription)
  const adClassificationUnavailable =
    contentCategories.data && !contentCategories.data.some((category) => category.id === 'ad')
  const queryClient = useQueryClient()
  const rulesKey = ['article-fetch-rules', subscription?.id] as const
  const savedRules = useQuery({
    queryKey: rulesKey,
    queryFn: () => feedService.getArticleFetchRules(subscription!.id),
    enabled: !!subscription && !isEditingVirtual,
  })
  const [draftRules, setDraftRules] = useState<ArticleFetchOptions>()
  const [headerText, setHeaderText] = useState('')
  const [cookie, setCookie] = useState('')
  const [clearHeaders, setClearHeaders] = useState(false)
  const [clearCookie, setClearCookie] = useState(false)
  const [rulesError, setRulesError] = useState<string>()
  const ruleOptions = draftRules ?? savedRules.data
  const [preview, setPreview] = useState<ValidateFeedResponse | null>(null)

  // Virtual feed form state
  const existingConfig = subscription?.feed.ingest_config
  const [virtualTitle, setVirtualTitle] = useState(subscription?.feed.title || '')
  const [virtualDescription, setVirtualDescription] = useState(subscription?.feed.description || '')
  const [defaultAuthor, setDefaultAuthor] = useState(existingConfig?.default_author || '')
  const [enableEmbedding, setEnableEmbedding] = useState(existingConfig?.enable_embedding ?? true)
  const [skipClassification, setSkipClassification] = useState(
    existingConfig?.skip_classification ?? true
  )
  const [autoFetchFulltext, setAutoFetchFulltext] = useState(
    existingConfig?.auto_fetch_fulltext ?? false
  )
  const [copiedField, setCopiedField] = useState<string | null>(null)
  const desktopServerUrl = useServerConfigStore((state) => state.apiUrl)

  const discover = useDiscoverFeed()
  const update = useUpdateSubscription()
  const createVirtual = useCreateVirtualFeed()
  const updateVirtual = useUpdateVirtualFeed()
  const validation = useMutation({ mutationFn: (value: string) => feedService.validateFeed(value) })
  const pending =
    validation.isPending ||
    discover.isPending ||
    update.isPending ||
    createVirtual.isPending ||
    updateVirtual.isPending
  const error =
    validation.error || discover.error || update.error || createVirtual.error || updateVirtual.error
  const folders = flattenFeedFolders(feedFolders)
  const items = [
    { value: '__ungrouped__', label: t('common.noFolder') },
    ...folders.map((folder) => ({ value: folder.id, label: folder.path })),
  ]

  useEffect(() => {
    void fetchFolders('feed')
  }, [fetchFolders])

  const copyText = async (field: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedField(field)
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000)
    } catch {
      // Clipboard may be unavailable
    }
  }

  const changeRules = (changes: Partial<ArticleFetchOptions>) => {
    if (!ruleOptions) return
    const { force_fulltext, css_selector, headless, request_origin } = ruleOptions
    setDraftRules({ force_fulltext, css_selector, headless, request_origin, ...changes })
    setRulesError(undefined)
  }

  const buildRules = (): ArticleFetchRuleUpdate | undefined => {
    if (
      !ruleOptions ||
      !(draftRules || headerText.trim() || cookie.trim() || clearHeaders || clearCookie)
    ) {
      return undefined
    }
    const rules: ArticleFetchRuleUpdate = {
      force_fulltext: ruleOptions.force_fulltext,
      css_selector: ruleOptions.css_selector?.trim() || null,
      headless: ruleOptions.headless,
      request_origin: ruleOptions.request_origin?.trim() || null,
    }
    if (clearHeaders) {
      rules.headers = null
    } else if (headerText.trim()) {
      const headers: [string, string][] = []
      const names = new Set<string>()
      for (const line of headerText.split('\n').filter((value) => value.trim())) {
        const colon = line.indexOf(':')
        const name = line.slice(0, colon).trim()
        const value = line.slice(colon + 1).trim()
        if (colon < 1 || !name || !value || names.has(name.toLowerCase())) {
          throw new Error(t('dialogs.editFeed.articleFetch.invalidHeaders'))
        }
        names.add(name.toLowerCase())
        headers.push([name, value])
      }
      rules.headers = Object.fromEntries(headers)
    }
    if (clearCookie) rules.cookie = null
    else if (cookie.trim()) rules.cookie = cookie.trim()

    if (!rules.request_origin && (rules.headers || rules.cookie)) {
      throw new Error(t('dialogs.editFeed.articleFetch.originRequired'))
    }
    return rules
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (pending || submitLock.current) return
    submitLock.current = true
    try {
      if (subscription && isEditingVirtual) {
        await updateVirtual.mutateAsync({
          feedId: subscription.feed_id,
          data: {
            title: virtualTitle.trim(),
            ...(autoReadAds !== undefined && { auto_read_ads: autoReadAds }),
            description: virtualDescription.trim() || null,
            ingest_config: {
              default_author: defaultAuthor.trim() || null,
              enable_embedding: enableEmbedding,
              skip_classification: skipClassification,
              auto_fetch_fulltext: autoFetchFulltext,
              retention_max_entries: existingConfig?.retention_max_entries ?? null,
            },
          },
        })
        if (folderId !== subscription.folder_id || subscription.custom_title !== null) {
          await update.mutateAsync({
            subscriptionId: subscription.id,
            data: {
              custom_title: null,
              folder_id: folderId,
            },
          })
        }
        onClose()
      } else if (subscription) {
        let rules: ArticleFetchRuleUpdate | undefined
        try {
          rules = buildRules()
        } catch (err) {
          setRulesError(err instanceof Error ? err.message : String(err))
          return
        }
        await update.mutateAsync({
          subscriptionId: subscription.id,
          data: {
            custom_title: customTitle.trim() || null,
            folder_id: folderId,
            ...(rules && { article_fetch_rules: rules }),
            ...(autoReadAds !== undefined && { auto_read_ads: autoReadAds }),
          },
        })
        if (rules) void queryClient.invalidateQueries({ queryKey: rulesKey })
        onClose()
      } else if (addMode === 'virtual') {
        const added = await createVirtual.mutateAsync({
          title: virtualTitle.trim(),
          description: virtualDescription.trim() || null,
          folder_id: folderId,
          ingest_config: {
            default_author: defaultAuthor.trim() || null,
            enable_embedding: enableEmbedding,
            skip_classification: skipClassification,
            auto_fetch_fulltext: autoFetchFulltext,
          },
        })
        onAdded?.(added)
        onClose()
      } else if (!preview) {
        const result = await validation.mutateAsync(url.trim())
        setPreview(result)
      } else if (!preview.existing_subscription_id) {
        const added = await discover.mutateAsync({ url: preview.url, folder_id: folderId })
        onAdded?.(added)
        onClose()
      }
    } catch {
      // Mutation errors stay in the dialog without losing the form.
    } finally {
      submitLock.current = false
    }
  }

  const fallbackOrigin =
    window.location.origin && window.location.origin !== 'null' ? window.location.origin : ''
  const serverBaseUrl = (desktopServerUrl || fallbackOrigin).replace(/\/+$/, '')
  const ingestEndpoint = subscription
    ? `${serverBaseUrl}/api/ingest/feeds/${subscription.feed_id}/entries`
    : ''

  const generalFields = (
    <>
      <Field>
        <FieldLabel htmlFor={`${id}-url`}>{t('manageSubscriptions.feedUrlOrWebsite')}</FieldLabel>
        <Input
          id={`${id}-url`}
          type="url"
          required
          value={subscription?.feed.url ?? url}
          readOnly={!!subscription}
          disabled={pending}
          aria-invalid={!!error}
          onChange={(event) => {
            setUrl(event.target.value)
            setPreview(null)
            validation.reset()
            discover.reset()
          }}
          placeholder="https://example.com/feed.xml"
        />
        {subscription && <FieldDescription>{t('dialogs.editFeed.urlReadOnly')}</FieldDescription>}
      </Field>
      {subscription && (
        <Field>
          <FieldLabel htmlFor={`${id}-title`}>{t('dialogs.editFeed.customTitle')}</FieldLabel>
          <Input
            id={`${id}-title`}
            value={customTitle}
            disabled={pending}
            onChange={(event) => setCustomTitle(event.target.value)}
            placeholder={subscription.feed.title || subscription.feed.url}
          />
          <FieldDescription>{t('manageSubscriptions.leaveEmpty')}</FieldDescription>
        </Field>
      )}
      {preview && (
        <Alert variant={preview.existing_subscription_id ? 'warning' : 'success'}>
          <AlertDescription>
            <span>{preview.title || t('manager.untitled')}</span>
            <span className="break-all">{preview.url}</span>
            {preview.existing_subscription_id && (
              <span>
                {t('dialogs.addFeed.alreadySubscribed')}{' '}
                {folders.find((folder) => folder.id === preview.existing_folder_id)?.path ||
                  t('common.noFolder')}
              </span>
            )}
          </AlertDescription>
        </Alert>
      )}
      <Field>
        <FieldLabel htmlFor={`${id}-folder`}>{t('dialogs.editFeed.folder')}</FieldLabel>
        <Select
          items={items}
          value={folderId ?? '__ungrouped__'}
          disabled={pending}
          onValueChange={(value) => setFolderId(value === '__ungrouped__' ? null : value)}
        >
          <SelectTrigger id={`${id}-folder`}>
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
      </Field>
    </>
  )

  const automationSection = subscription && (
    <FeedSettingsSection title={t('automations.title')} open>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <p id={`${id}-auto-read-ads-label`} className="text-sm font-medium">
            {t('automations.autoReadAds')}
          </p>
          <p id={`${id}-auto-read-ads-description`} className="text-muted-foreground text-sm">
            {t(
              adClassificationUnavailable || (isEditingVirtual && skipClassification)
                ? 'automations.classificationUnavailable'
                : 'automations.autoReadAdsDescription'
            )}
          </p>
        </div>
        <Switch
          aria-labelledby={`${id}-auto-read-ads-label`}
          aria-describedby={`${id}-auto-read-ads-description`}
          checked={autoReadAds ?? subscription.auto_read_ads ?? false}
          disabled={pending}
          onCheckedChange={setAutoReadAds}
        />
      </div>
    </FeedSettingsSection>
  )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {subscription
              ? t(isEditingVirtual ? 'dialogs.editFeed.virtualTitle' : 'dialogs.editFeed.title')
              : t('dialogs.addFeed.title')}
          </DialogTitle>
          <DialogDescription>
            {subscription
              ? t(
                  isEditingVirtual
                    ? 'dialogs.editFeed.virtualDescription'
                    : 'dialogs.editFeed.description'
                )
              : t(
                  addMode === 'virtual'
                    ? 'dialogs.addFeed.virtualDescription'
                    : 'dialogs.addFeed.urlDescription'
                )}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogPanel>
            <Fieldset className="max-w-none">
              {!subscription && (
                <Tabs
                  value={addMode}
                  onValueChange={(value) => {
                    if (value === 'rss' || value === 'virtual') {
                      setAddMode(value)
                      validation.reset()
                      discover.reset()
                      createVirtual.reset()
                    }
                  }}
                >
                  <TabsList className="w-full">
                    <TabsTab value="rss" className="flex-1">
                      <Rss />
                      {t('dialogs.addFeed.rssTab')}
                    </TabsTab>
                    <TabsTab value="virtual" className="flex-1">
                      <Bot />
                      {t('dialogs.addFeed.virtualTab')}
                    </TabsTab>
                  </TabsList>
                </Tabs>
              )}

              {error && (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertDescription>{apiErrorMessage(error)}</AlertDescription>
                </Alert>
              )}

              {isVirtualForm ? (
                <>
                  {subscription && (
                    <div className="border-border/60 bg-muted/30 space-y-2.5 rounded-lg border p-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground text-xs font-medium">
                            {t('dialogs.editFeed.virtualFeedId')}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => void copyText('feed-id', subscription.feed_id)}
                          >
                            {copiedField === 'feed-id' ? (
                              <>
                                <Check className="text-green-600 dark:text-green-500" />
                                {t('dialogs.editFeed.copied')}
                              </>
                            ) : (
                              <>
                                <Copy />
                                {t('dialogs.editFeed.copy')}
                              </>
                            )}
                          </Button>
                        </div>
                        <code className="block font-mono text-xs break-all">
                          {subscription.feed_id}
                        </code>
                      </div>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground text-xs font-medium">
                            {t('dialogs.editFeed.virtualIngestUrl')}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => void copyText('ingest-url', ingestEndpoint)}
                          >
                            {copiedField === 'ingest-url' ? (
                              <>
                                <Check className="text-green-600 dark:text-green-500" />
                                {t('dialogs.editFeed.copied')}
                              </>
                            ) : (
                              <>
                                <Copy />
                                {t('dialogs.editFeed.copy')}
                              </>
                            )}
                          </Button>
                        </div>
                        <code className="block font-mono text-xs break-all">{ingestEndpoint}</code>
                      </div>
                      <p className="text-muted-foreground text-xs">
                        {t('dialogs.editFeed.virtualIngestHint')}
                      </p>
                    </div>
                  )}

                  <Field>
                    <FieldLabel htmlFor={`${id}-virtual-title`}>
                      {t('dialogs.addFeed.virtualTitle')}
                    </FieldLabel>
                    <Input
                      id={`${id}-virtual-title`}
                      required
                      maxLength={500}
                      value={virtualTitle}
                      disabled={pending}
                      onChange={(event) => setVirtualTitle(event.target.value)}
                      placeholder={t('dialogs.addFeed.virtualTitlePlaceholder')}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor={`${id}-virtual-desc`}>
                      {t('dialogs.addFeed.virtualDescLabel')}
                    </FieldLabel>
                    <Textarea
                      id={`${id}-virtual-desc`}
                      rows={2}
                      maxLength={2000}
                      value={virtualDescription}
                      disabled={pending}
                      onChange={(event) => setVirtualDescription(event.target.value)}
                      placeholder={t('dialogs.addFeed.virtualDescPlaceholder')}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor={`${id}-virtual-author`}>
                      {t('dialogs.addFeed.virtualDefaultAuthor')}
                    </FieldLabel>
                    <Input
                      id={`${id}-virtual-author`}
                      maxLength={200}
                      value={defaultAuthor}
                      disabled={pending}
                      onChange={(event) => setDefaultAuthor(event.target.value)}
                      placeholder={t('dialogs.addFeed.virtualDefaultAuthorPlaceholder')}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor={`${id}-folder`}>{t('dialogs.editFeed.folder')}</FieldLabel>
                    <Select
                      items={items}
                      value={folderId ?? '__ungrouped__'}
                      disabled={pending}
                      onValueChange={(value) =>
                        setFolderId(value === '__ungrouped__' ? null : value)
                      }
                    >
                      <SelectTrigger id={`${id}-folder`}>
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
                  </Field>

                  <div className="space-y-2 rounded-lg border px-3 py-2.5">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={enableEmbedding}
                        disabled={pending}
                        onChange={(event) => setEnableEmbedding(event.target.checked)}
                      />
                      {t('dialogs.addFeed.virtualEnableEmbedding')}
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={skipClassification}
                        disabled={pending}
                        onChange={(event) => setSkipClassification(event.target.checked)}
                      />
                      {t('dialogs.addFeed.virtualSkipClassification')}
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={autoFetchFulltext}
                        disabled={pending}
                        onChange={(event) => setAutoFetchFulltext(event.target.checked)}
                      />
                      {t('dialogs.addFeed.virtualAutoFetchFulltext')}
                    </label>
                  </div>
                </>
              ) : (
                <>
                  {subscription ? (
                    <FeedSettingsSection title={t('dialogs.editFeed.general')} open>
                      {generalFields}
                    </FeedSettingsSection>
                  ) : (
                    generalFields
                  )}
                  {automationSection}
                  {subscription && (
                    <details className="rounded-lg border px-3 py-2">
                      <summary className="cursor-pointer text-sm font-medium">
                        {t('dialogs.editFeed.articleFetch.title')}
                      </summary>
                      <div className="mt-3 grid gap-3">
                        {savedRules.isPending && (
                          <Loader2
                            role="status"
                            aria-label={t('states.loading')}
                            className="size-4 animate-spin"
                          />
                        )}
                        {savedRules.isError && (
                          <Alert variant="error">
                            <AlertCircle />
                            <AlertDescription>{apiErrorMessage(savedRules.error)}</AlertDescription>
                          </Alert>
                        )}
                        {rulesError && (
                          <Alert variant="error">
                            <AlertCircle />
                            <AlertDescription>{rulesError}</AlertDescription>
                          </Alert>
                        )}
                        {ruleOptions && (
                          <>
                            <p className="text-muted-foreground text-sm">
                              {t('dialogs.editFeed.articleFetch.description')}
                            </p>
                            <label className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={ruleOptions.force_fulltext}
                                disabled={pending}
                                onChange={(event) =>
                                  changeRules({ force_fulltext: event.target.checked })
                                }
                              />
                              {t('dialogs.editFeed.articleFetch.forceFulltext')}
                            </label>
                            <Field>
                              <FieldLabel htmlFor={`${id}-selector`}>
                                {t('dialogs.editFeed.articleFetch.selector')}
                              </FieldLabel>
                              <Input
                                id={`${id}-selector`}
                                maxLength={512}
                                value={ruleOptions.css_selector ?? ''}
                                disabled={pending}
                                placeholder="article .post-content"
                                onChange={(event) =>
                                  changeRules({ css_selector: event.target.value })
                                }
                              />
                            </Field>
                            <label className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={ruleOptions.headless}
                                disabled={pending}
                                onChange={(event) =>
                                  changeRules({ headless: event.target.checked })
                                }
                              />
                              {t('dialogs.editFeed.articleFetch.headless')}
                            </label>
                            {ruleOptions.headless && (
                              <p className="text-muted-foreground text-sm">
                                {t('dialogs.editFeed.articleFetch.headlessHelp')}
                              </p>
                            )}
                            <Field>
                              <FieldLabel htmlFor={`${id}-origin`}>
                                {t('dialogs.editFeed.articleFetch.origin')}
                              </FieldLabel>
                              <Input
                                id={`${id}-origin`}
                                type="url"
                                maxLength={2048}
                                value={ruleOptions.request_origin ?? ''}
                                disabled={pending}
                                placeholder="https://example.com"
                                onChange={(event) =>
                                  changeRules({ request_origin: event.target.value })
                                }
                              />
                              <FieldDescription>
                                {t('dialogs.editFeed.articleFetch.originHelp')}
                              </FieldDescription>
                            </Field>
                            <Field>
                              <FieldLabel htmlFor={`${id}-cookie`}>Cookie</FieldLabel>
                              <Input
                                id={`${id}-cookie`}
                                type="password"
                                autoComplete="off"
                                maxLength={8192}
                                disabled={pending || clearCookie}
                                value={cookie}
                                onChange={(event) => {
                                  setCookie(event.target.value)
                                  setRulesError(undefined)
                                }}
                                placeholder={
                                  savedRules.data?.has_cookie
                                    ? t('dialogs.editFeed.articleFetch.keepSaved')
                                    : 'session=…'
                                }
                              />
                              {savedRules.data?.has_cookie && (
                                <label className="flex items-center gap-2 text-sm">
                                  <input
                                    type="checkbox"
                                    checked={clearCookie}
                                    disabled={pending}
                                    onChange={(event) => setClearCookie(event.target.checked)}
                                  />
                                  {t('dialogs.editFeed.articleFetch.clearCookie')}
                                </label>
                              )}
                            </Field>
                            <Field>
                              <FieldLabel htmlFor={`${id}-headers`}>
                                {t('dialogs.editFeed.articleFetch.headers')}
                              </FieldLabel>
                              <Textarea
                                id={`${id}-headers`}
                                rows={2}
                                autoComplete="off"
                                spellCheck={false}
                                disabled={pending || clearHeaders}
                                value={headerText}
                                onChange={(event) => {
                                  setHeaderText(event.target.value)
                                  setRulesError(undefined)
                                }}
                                placeholder={
                                  savedRules.data?.has_headers
                                    ? t('dialogs.editFeed.articleFetch.keepSaved')
                                    : 'User-Agent: …'
                                }
                              />
                              <FieldDescription>
                                {t('dialogs.editFeed.articleFetch.headersHelp')}
                              </FieldDescription>
                              {savedRules.data?.has_headers && (
                                <label className="flex items-center gap-2 text-sm">
                                  <input
                                    type="checkbox"
                                    checked={clearHeaders}
                                    disabled={pending}
                                    onChange={(event) => setClearHeaders(event.target.checked)}
                                  />
                                  {t('dialogs.editFeed.articleFetch.clearHeaders')}
                                </label>
                              )}
                            </Field>
                          </>
                        )}
                      </div>
                    </details>
                  )}
                </>
              )}
              {isVirtualForm && automationSection}
            </Fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={
                pending ||
                (isVirtualForm
                  ? !virtualTitle.trim()
                  : !subscription && (!url.trim() || !!preview?.existing_subscription_id))
              }
            >
              {pending && <Loader2 data-icon="inline-start" className="animate-spin" />}
              {t(
                pending
                  ? 'common.saving'
                  : subscription
                    ? 'common.save'
                    : addMode === 'virtual'
                      ? 'dialogs.addFeed.createVirtual'
                      : preview
                        ? 'dialogs.addFeed.add'
                        : 'dialogs.addFeed.validate'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
