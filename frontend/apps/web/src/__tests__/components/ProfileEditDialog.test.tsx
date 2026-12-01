import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AxiosError } from 'axios'
import { authService } from '@glean/api-client'
import { ProfileEditDialog } from '@/components/dialogs/ProfileEditDialog'
import { useAuthStore } from '@/stores/authStore'
import { createMockUser } from '../helpers/mockData'

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@glean/api-client', () => ({
  authService: { updateUser: vi.fn(), changePassword: vi.fn() },
}))

const user = createMockUser({ name: 'Before', username: 'provider-handle' })

describe('ProfileEditDialog', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    useAuthStore.getState().setUser(user)
  })

  afterEach(cleanup)

  it('trims the name and updates the signed-in user on save', async () => {
    const onSaved = vi.fn()
    vi.mocked(authService.updateUser).mockResolvedValue({ ...user, name: 'After' })
    render(<ProfileEditDialog field="name" name={user.name ?? ''} onSaved={onSaved} />)

    fireEvent.click(screen.getByRole('button', { name: 'profile.changeName' }))
    const input = screen.getByLabelText('profile.name')
    expect(input).toHaveValue('Before')
    fireEvent.change(input, { target: { value: '  After  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'actions.save' }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(authService.updateUser).toHaveBeenCalledWith({ name: 'After' })
    expect(useAuthStore.getState().user).toEqual({ ...user, name: 'After' })
  })

  it('checks confirmation, displays password errors, and clears the form after success', async () => {
    const onSaved = vi.fn()
    const incorrectPassword = new AxiosError('Current password is incorrect')
    incorrectPassword.status = 400
    vi.mocked(authService.changePassword)
      .mockRejectedValueOnce(incorrectPassword)
      .mockResolvedValueOnce(undefined)
    render(<ProfileEditDialog field="password" onSaved={onSaved} />)

    const openDialog = () =>
      fireEvent.click(screen.getByRole('button', { name: 'profile.changePassword' }))
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'actions.save' }))
    openDialog()
    const current = screen.getByLabelText('profile.currentPassword')
    const next = screen.getByLabelText('profile.newPassword')
    const confirmation = screen.getByLabelText('profile.confirmPassword')
    fireEvent.change(current, { target: { value: 'wrong-password' } })
    fireEvent.change(next, { target: { value: 'new-password' } })
    fireEvent.change(confirmation, { target: { value: 'different-password' } })
    save()
    expect(screen.getByRole('alert')).toHaveTextContent('profile.passwordMismatch')
    expect(authService.changePassword).not.toHaveBeenCalled()

    fireEvent.change(confirmation, { target: { value: 'new-password' } })
    save()
    expect(await screen.findByRole('alert')).toHaveTextContent('profile.incorrectPassword')
    fireEvent.change(current, { target: { value: 'current-password' } })
    save()
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(authService.changePassword).toHaveBeenLastCalledWith({
      current_password: 'current-password',
      new_password: 'new-password',
    })

    openDialog()
    expect(screen.getByLabelText('profile.currentPassword')).toHaveValue('')
    expect(screen.getByLabelText('profile.newPassword')).toHaveValue('')
    expect(screen.getByLabelText('profile.confirmPassword')).toHaveValue('')
  })
})
