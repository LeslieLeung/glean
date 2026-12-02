import { useState, type FormEvent } from 'react'
import { useUsers, useToggleUserStatus } from '../hooks/useUsers'
import api from '../lib/api'
import { useAuthStore } from '../stores/authStore'
import { hashPassword } from '@glean/api-client'
import {
  Badge,
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  Input,
  Skeleton,
} from '@glean/ui'
import { Search, CheckCircle, XCircle, Loader2 } from 'lucide-react'
import { format } from 'date-fns'
import { useTranslation } from '@glean/i18n'

/**
 * User management page.
 */
export default function UsersPage() {
  const { t } = useTranslation(['admin', 'common'])
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [resetUser, setResetUser] = useState<{ id: string; email: string } | null>(null)
  const [resetError, setResetError] = useState('')
  const [resetPending, setResetPending] = useState(false)
  const [resetSuccess, setResetSuccess] = useState('')
  const isSuperAdmin = useAuthStore((state) => state.admin?.role === 'super_admin')

  const { data, isLoading } = useUsers({ page, per_page: 20, search: search || undefined })
  const toggleMutation = useToggleUserStatus()

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    setSearch(searchInput)
    setPage(1)
  }

  const handleToggleStatus = async (userId: string, currentStatus: boolean) => {
    await toggleMutation.mutateAsync({ userId, isActive: !currentStatus })
  }

  const handleResetPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!resetUser || resetPending) return

    const form = event.currentTarget
    const formData = new FormData(form)
    const password = formData.get('password')
    if (typeof password !== 'string' || Array.from(password).length < 8) {
      setResetError(t('admin:users.passwordTooShort'))
      return
    }
    if (password !== formData.get('confirmPassword')) {
      setResetError(t('admin:users.passwordMismatch'))
      return
    }

    setResetError('')
    setResetPending(true)
    try {
      await api.post(`/users/${resetUser.id}/reset-password`, {
        password: await hashPassword(password),
      })
      form.reset()
      setResetSuccess(t('admin:users.passwordResetSuccess', { email: resetUser.email }))
      setResetUser(null)
    } catch {
      setResetError(t('admin:users.passwordResetError'))
    } finally {
      setResetPending(false)
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header */}
      <div className="border-border bg-card border-b px-8 py-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-foreground text-2xl font-bold">{t('admin:users.title')}</h1>
            <p className="text-muted-foreground mt-1 text-sm">{t('admin:users.subtitle')}</p>
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-8">
        {/* Search */}
        <div className="mb-6">
          <form onSubmit={handleSearch} className="flex gap-2">
            <div className="relative max-w-md flex-1">
              <Search className="text-muted-foreground absolute top-1/2 left-3 h-5 w-5 -translate-y-1/2" />
              <Input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t('admin:users.searchPlaceholder')}
                className="pl-10"
              />
            </div>
            <Button type="submit">{t('admin:users.search')}</Button>
            {search && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSearch('')
                  setSearchInput('')
                  setPage(1)
                }}
              >
                {t('admin:users.clear')}
              </Button>
            )}
          </form>
        </div>

        {resetSuccess && (
          <p role="status" className="text-foreground mb-4 text-sm">
            {resetSuccess}
          </p>
        )}

        {/* Users table */}
        <div className="border-border bg-card rounded-xl border shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-border bg-muted/50 border-b">
                  <th className="text-muted-foreground px-6 py-4 text-left text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.email')}
                  </th>
                  <th className="text-muted-foreground px-6 py-4 text-left text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.name')}
                  </th>
                  <th className="text-muted-foreground px-6 py-4 text-left text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.status')}
                  </th>
                  <th className="text-muted-foreground px-6 py-4 text-left text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.created')}
                  </th>
                  <th className="text-muted-foreground px-6 py-4 text-left text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.lastLogin')}
                  </th>
                  <th className="text-muted-foreground px-6 py-4 text-right text-xs font-semibold tracking-wider uppercase">
                    {t('admin:users.table.actions')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {isLoading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <tr key={i}>
                      <td className="px-6 py-4">
                        <Skeleton className="h-4 w-48" />
                      </td>
                      <td className="px-6 py-4">
                        <Skeleton className="h-4 w-24" />
                      </td>
                      <td className="px-6 py-4">
                        <Skeleton className="h-6 w-16" />
                      </td>
                      <td className="px-6 py-4">
                        <Skeleton className="h-4 w-32" />
                      </td>
                      <td className="px-6 py-4">
                        <Skeleton className="h-4 w-32" />
                      </td>
                      <td className="px-6 py-4">
                        <Skeleton className="ml-auto h-8 w-20" />
                      </td>
                    </tr>
                  ))
                ) : data && data.items.length > 0 ? (
                  data.items.map((user) => (
                    <tr key={user.id} className="hover:bg-muted/50 transition-colors">
                      <td className="px-6 py-4">
                        <p className="text-foreground text-sm font-medium">{user.email}</p>
                      </td>
                      <td className="px-6 py-4">
                        <p className="text-muted-foreground text-sm">{user.username || '-'}</p>
                      </td>
                      <td className="px-6 py-4">
                        {user.is_active ? (
                          <Badge variant="default" className="gap-1">
                            <CheckCircle className="h-3 w-3" />
                            {t('admin:users.active')}
                          </Badge>
                        ) : (
                          <Badge variant="destructive" className="gap-1">
                            <XCircle className="h-3 w-3" />
                            {t('admin:users.inactive')}
                          </Badge>
                        )}
                      </td>
                      <td className="px-6 py-4">
                        <p className="text-muted-foreground text-sm">
                          {format(new Date(user.created_at), 'MMM d, yyyy')}
                        </p>
                      </td>
                      <td className="px-6 py-4">
                        <p className="text-muted-foreground text-sm">
                          {user.last_login_at
                            ? format(new Date(user.last_login_at), 'MMM d, yyyy HH:mm')
                            : t('admin:users.never')}
                        </p>
                      </td>
                      <td className="px-6 py-4 text-right">
                        {isSuperAdmin && user.has_local_password && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="mr-2"
                            onClick={() => {
                              setResetError('')
                              setResetSuccess('')
                              setResetUser({ id: user.id, email: user.email })
                            }}
                          >
                            {t('admin:users.resetPassword')}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant={user.is_active ? 'destructive-outline' : 'default'}
                          onClick={() => handleToggleStatus(user.id, user.is_active)}
                          disabled={toggleMutation.isPending}
                        >
                          {toggleMutation.isPending ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : user.is_active ? (
                            t('admin:users.disable')
                          ) : (
                            t('admin:users.enable')
                          )}
                        </Button>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={6} className="px-6 py-12 text-center">
                      <p className="text-muted-foreground text-sm">
                        {search ? t('admin:users.emptyFiltered') : t('admin:users.empty')}
                      </p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {data && data.total_pages > 1 && (
            <div className="border-border flex items-center justify-between border-t px-6 py-4">
              <p className="text-muted-foreground text-sm">
                {t('admin:users.pagination.page', {
                  page: data.page,
                  totalPages: data.total_pages,
                  total: data.total,
                })}
              </p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={data.page === 1}
                >
                  {t('admin:users.pagination.previous')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setPage((p) => p + 1)}
                  disabled={data.page === data.total_pages}
                >
                  {t('admin:users.pagination.next')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
      <Dialog
        open={resetUser !== null}
        onOpenChange={(open) => {
          if (!open && !resetPending) setResetUser(null)
        }}
      >
        <DialogPopup showCloseButton={false}>
          <form onSubmit={handleResetPassword} onChange={() => setResetError('')}>
            <DialogHeader>
              <DialogTitle>{t('admin:users.resetPassword')}</DialogTitle>
              <DialogDescription>
                {t('admin:users.resetPasswordDescription', { email: resetUser?.email })}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-4">
              <label className="block space-y-1 text-sm">
                <span>{t('admin:users.newPassword')}</span>
                <Input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  disabled={resetPending}
                />
              </label>
              <label className="block space-y-1 text-sm">
                <span>{t('admin:users.confirmPassword')}</span>
                <Input
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  disabled={resetPending}
                />
              </label>
              {resetError && (
                <p role="alert" className="text-destructive text-sm">
                  {resetError}
                </p>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setResetUser(null)}
                disabled={resetPending}
              >
                {t('common:actions.cancel')}
              </Button>
              <Button type="submit" disabled={resetPending}>
                {resetPending ? t('common:states.saving') : t('admin:users.resetPassword')}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </div>
  )
}
