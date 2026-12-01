import { useEffect, useId, useRef, useState } from 'react'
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
} from '@glean/ui'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useDiscoverFeed, useUpdateSubscription } from '../../hooks/useSubscriptions'
import { useFolderStore } from '../../stores/folderStore'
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

function FeedDialog({ onClose, subscription, defaultFolderId = null, onAdded }: FeedDialogProps) {
  const { t } = useTranslation('feeds')
  const id = useId()
  const { feedFolders, fetchFolders } = useFolderStore()
  const submitLock = useRef(false)
  const [url, setUrl] = useState('')
  const [customTitle, setCustomTitle] = useState(subscription?.custom_title || '')
  const [folderId, setFolderId] = useState(subscription?.folder_id ?? defaultFolderId)
  const queryClient = useQueryClient()
  const rulesKey = ['article-fetch-rules', subscription?.id] as const
  const savedRules = useQuery({
    queryKey: rulesKey,
    queryFn: () => feedService.getArticleFetchRules(subscription!.id),
    enabled: !!subscription,
  })
  const [draftRules, setDraftRules] = useState<ArticleFetchOptions>()
  const [headerText, setHeaderText] = useState('')
  const [cookie, setCookie] = useState('')
  const [clearHeaders, setClearHeaders] = useState(false)
  const [clearCookie, setClearCookie] = useState(false)
  const [rulesError, setRulesError] = useState<string>()
  const ruleOptions = draftRules ?? savedRules.data
  const [preview, setPreview] = useState<ValidateFeedResponse | null>(null)
  const discover = useDiscoverFeed()
  const update = useUpdateSubscription()
  const validation = useMutation({ mutationFn: (value: string) => feedService.validateFeed(value) })
  const pending = validation.isPending || discover.isPending || update.isPending
  const error = validation.error || discover.error || update.error
  const folders = flattenFeedFolders(feedFolders)
  const items = [
    { value: '__ungrouped__', label: t('common.noFolder') },
    ...folders.map((folder) => ({ value: folder.id, label: folder.path })),
  ]

  useEffect(() => {
    void fetchFolders('feed')
  }, [fetchFolders])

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
      if (subscription) {
        let rules: ArticleFetchRuleUpdate | undefined
        try {
          rules = buildRules()
        } catch (error) {
          setRulesError(error instanceof Error ? error.message : String(error))
          return
        }
        await update.mutateAsync({
          subscriptionId: subscription.id,
          data: {
            custom_title: customTitle.trim() || null,
            folder_id: folderId,
            ...(rules && { article_fetch_rules: rules }),
          },
        })
        if (rules) void queryClient.invalidateQueries({ queryKey: rulesKey })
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
            {t(subscription ? 'dialogs.editFeed.title' : 'dialogs.addFeed.title')}
          </DialogTitle>
          <DialogDescription>
            {t(subscription ? 'dialogs.editFeed.description' : 'dialogs.addFeed.urlDescription')}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogPanel>
            <Fieldset className="max-w-none">
              {error && (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertDescription>{apiErrorMessage(error)}</AlertDescription>
                </Alert>
              )}
              <Field>
                <FieldLabel htmlFor={`${id}-url`}>
                  {t('manageSubscriptions.feedUrlOrWebsite')}
                </FieldLabel>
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
                {subscription && (
                  <FieldDescription>{t('dialogs.editFeed.urlReadOnly')}</FieldDescription>
                )}
              </Field>
              {subscription && (
                <Field>
                  <FieldLabel htmlFor={`${id}-title`}>
                    {t('dialogs.editFeed.customTitle')}
                  </FieldLabel>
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
                            onChange={(event) => changeRules({ css_selector: event.target.value })}
                          />
                        </Field>
                        <label className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={ruleOptions.headless}
                            disabled={pending}
                            onChange={(event) => changeRules({ headless: event.target.checked })}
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
            </Fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={
                pending || (!subscription && (!url.trim() || !!preview?.existing_subscription_id))
              }
            >
              {pending && <Loader2 data-icon="inline-start" className="animate-spin" />}
              {t(
                pending
                  ? 'common.saving'
                  : subscription
                    ? 'common.save'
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
