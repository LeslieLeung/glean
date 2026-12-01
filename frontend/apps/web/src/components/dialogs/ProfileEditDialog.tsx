import { useId, useState, type FormEvent } from 'react'
import { isAxiosError } from 'axios'
import { authService } from '@glean/api-client'
import { useTranslation } from '@glean/i18n'
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
} from '@glean/ui'
import { useAuthStore } from '../../stores/authStore'

interface ProfileEditDialogProps {
  field: 'name' | 'password'
  name?: string
  onSaved: () => void
}

export function ProfileEditDialog({ field, name, onSaved }: ProfileEditDialogProps) {
  const { t } = useTranslation('settings')
  const { t: tCommon } = useTranslation('common')
  const updateName = useAuthStore((state) => state.updateName)
  const formId = useId()
  const [open, setOpen] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState('')
  const editingName = field === 'name'
  const title = t(editingName ? 'profile.changeName' : 'profile.changePassword')

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isSaving) return

    const form = event.currentTarget
    const values = new FormData(form)
    const nextName = String(values.get('name') ?? '').trim()
    const currentPassword = String(values.get('currentPassword') ?? '')
    const newPassword = String(values.get('newPassword') ?? '')

    if (editingName && (!nextName || [...nextName].length > 100)) {
      setError(t('profile.invalidName'))
      return
    }
    if (!editingName && newPassword.length < 8) {
      setError(t('profile.passwordTooShort'))
      return
    }
    if (!editingName && newPassword !== values.get('confirmPassword')) {
      setError(t('profile.passwordMismatch'))
      return
    }

    setError('')
    setIsSaving(true)
    try {
      if (editingName) {
        await updateName(nextName)
      } else {
        await authService.changePassword({
          current_password: currentPassword,
          new_password: newPassword,
        })
      }
      form.reset()
      setOpen(false)
      onSaved()
    } catch (error) {
      const status = isAxiosError(error) ? (error.response?.status ?? error.status) : undefined
      if (!editingName && status === 400) {
        setError(t('profile.incorrectPassword'))
      } else if (!editingName && status === 403) {
        setError(t('profile.passwordUnavailable'))
      } else if (status === 429) {
        setError(t('profile.tooManyAttempts'))
      } else {
        setError(t('profile.updateFailed'))
      }
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (isSaving) return
        setError('')
        setOpen(nextOpen)
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="sm" className="shrink-0" />}>
        {title}
      </DialogTrigger>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form id={formId} onSubmit={handleSubmit} className="space-y-4">
            {editingName ? (
              <div className="space-y-2">
                <Label htmlFor={`${formId}-name`}>{t('profile.name')}</Label>
                <Input
                  id={`${formId}-name`}
                  name="name"
                  defaultValue={name}
                  autoComplete="nickname"
                  required
                  readOnly={isSaving}
                />
              </div>
            ) : (
              (['currentPassword', 'newPassword', 'confirmPassword'] as const).map((key) => (
                <div key={key} className="space-y-2">
                  <Label htmlFor={`${formId}-${key}`}>{t(`profile.${key}`)}</Label>
                  <Input
                    id={`${formId}-${key}`}
                    name={key}
                    type="password"
                    autoComplete={key === 'currentPassword' ? 'current-password' : 'new-password'}
                    required
                    readOnly={isSaving}
                  />
                </div>
              ))
            )}
            {error && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={isSaving} />}>
            {tCommon('actions.cancel')}
          </DialogClose>
          <Button form={formId} type="submit" disabled={isSaving}>
            {tCommon(isSaving ? 'states.saving' : 'actions.save')}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}
