import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ForgotPasswordModal from '../src/components/auth/ForgotPasswordModal.vue'

let wrapper
let post

function dialog() {
  return new DOMWrapper(document.body).get('[role="dialog"]')
}

async function openRecovery(props = {}) {
  wrapper = mount(ForgotPasswordModal, {
    attachTo: document.body,
    props: { isOpen: true, ...props },
  })
  await flushPromises()
}

async function submitRecovery() {
  await dialog().get('form').trigger('submit')
  await flushPromises()
}

async function fillPasswords(password, confirmation = password) {
  await dialog().get('#reset-new-password').setValue(password)
  await dialog().get('#reset-confirm-password').setValue(confirmation)
}

function dispatchKey(key) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }))
}

function clickBackdrop() {
  const backdrop = new DOMWrapper(dialog().element.parentElement)
  return backdrop.trigger('click')
}

beforeEach(() => {
  vi.spyOn(axios, 'get').mockResolvedValue({
    status: 200,
    data: { googleEnabled: false, turnstileEnabled: false, turnstileSiteKey: null },
  })
  post = vi.spyOn(axios, 'post').mockRejectedValue(new Error('Unexpected recovery request'))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  delete window.turnstile
  vi.restoreAllMocks()
})

describe('requesting a password recovery link', () => {
  it('reports a missing email without sending a recovery request', async () => {
    await openRecovery()
    await dialog().get('#reset-email').setValue('   ')

    await submitRecovery()

    expect(dialog().get('[role="alert"]').text()).toMatch(/email wajib diisi/i)
    expect(post).not.toHaveBeenCalled()
  })

  it('requires a security challenge before a recovery request can be submitted', async () => {
    vi.mocked(axios.get).mockResolvedValue({
      status: 200,
      data: { googleEnabled: false, turnstileEnabled: true, turnstileSiteKey: 'local-test-site-key' },
    })
    window.turnstile = { render: () => 'local-widget' }
    await openRecovery({ initialEmail: 'engineer@polaris.test' })

    expect(dialog().get('button[type="submit"]').element.disabled).toBe(true)
    await submitRecovery()

    expect(dialog().get('[role="alert"]').text()).toMatch(/selesaikan verifikasi keamanan/i)
    expect(post).not.toHaveBeenCalled()
  })

  it('shows a retryable error after a network failure and falls back to inbox instructions on success', async () => {
    post.mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({ status: 202, data: {} })
    await openRecovery()
    await dialog().get('#reset-email').setValue('engineer@polaris.test')

    await submitRecovery()

    expect(dialog().get('[role="alert"]').text()).toMatch(/gagal memproses permintaan/i)
    expect(dialog().get('button[type="submit"]').element.disabled).toBe(false)

    await submitRecovery()

    expect(post).toHaveBeenCalledTimes(2)
    expect(post).toHaveBeenLastCalledWith('/api/v1/auth/forgot-password', {
      email: 'engineer@polaris.test',
    })
    expect(dialog().get('[role="status"]').text()).toMatch(/periksa kotak masuk/i)
    expect(dialog().find('[role="alert"]').exists()).toBe(false)
    expect(dialog().get('#reset-email').element.value).toBe('engineer@polaris.test')
  })
})

describe('setting a new password from a recovery link', () => {
  it('opens the password tab for a link token, clears a stale draft when another link arrives, and can return to the email form', async () => {
    await openRecovery({ initialEmail: 'engineer@polaris.test', initialResetToken: ' first-link ' })

    expect(dialog().findAll('[role="tab"]')[1].attributes('aria-selected')).toBe('true')
    expect(dialog().get('#reset-token').element.value).toBe('first-link')
    await fillPasswords('Password42')
    await wrapper.setProps({ initialResetToken: ' second-link ' })

    expect(dialog().get('#reset-token').element.value).toBe('second-link')
    expect(dialog().get('#reset-new-password').element.value).toBe('')
    expect(dialog().get('#reset-confirm-password').element.value).toBe('')

    const backButton = dialog().findAll('button').find((button) => button.text() === 'Langkah 1')
    await backButton.trigger('click')

    expect(dialog().findAll('[role="tab"]')[0].attributes('aria-selected')).toBe('true')
    expect(dialog().get('#reset-email').element.value).toBe('engineer@polaris.test')
  })

  it.each([
    { name: 'an empty token', token: '   ', password: 'Password42', confirmation: 'Password42', error: /token pemulihan wajib diisi/i },
    { name: 'an empty password', token: 'link-token', password: '', confirmation: '', error: /minimal 8 karakter/i },
    { name: 'a seven-character password', token: 'link-token', password: 'Pass123', confirmation: 'Pass123', error: /minimal 8 karakter/i },
    { name: 'a password without numbers', token: 'link-token', password: 'OnlyLetters', confirmation: 'OnlyLetters', error: /kombinasi huruf serta angka/i },
    { name: 'a password without letters', token: 'link-token', password: '12345678', confirmation: '12345678', error: /kombinasi huruf serta angka/i },
    { name: 'mismatched confirmation', token: 'link-token', password: 'Password42', confirmation: 'Password43', error: /konfirmasi kata sandi baru tidak cocok/i },
  ])('rejects $name before sending a reset request', async ({ token, password, confirmation, error }) => {
    await openRecovery({ initialResetToken: 'initial-token' })
    await dialog().get('#reset-token').setValue(token)
    await fillPasswords(password, confirmation)

    await submitRecovery()

    expect(dialog().get('[role="alert"]').text()).toMatch(error)
    expect(post).not.toHaveBeenCalled()
    expect(wrapper.emitted('reset-complete')).toBeUndefined()
  })

  it.each([
    [{ message: 'Kata sandi untuk akun studio sudah diperbarui' }, 'Kata sandi untuk akun studio sudah diperbarui'],
    [{}, 'Kata sandi berhasil diperbarui. Silakan masuk menggunakan kata sandi baru.'],
  ])('notifies the sign-in flow after the reset endpoint succeeds with %j', async (data, message) => {
    post.mockResolvedValueOnce({ status: 200, data })
    await openRecovery({ initialEmail: ' engineer@polaris.test ', initialResetToken: 'initial-token' })
    await dialog().get('#reset-token').setValue('  copied-link-token  ')
    await fillPasswords('Pass1234')

    await submitRecovery()

    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/reset-password', {
      token: 'copied-link-token',
      newPassword: 'Pass1234',
      confirmPassword: 'Pass1234',
    })
    expect(wrapper.emitted('reset-complete')).toEqual([[{ email: 'engineer@polaris.test', message }]])
    expect(dialog().find('[role="alert"]').exists()).toBe(false)
  })

  it.each([
    ['expired recovery token', { response: { status: 400, data: { error: 'Token pemulihan telah kedaluwarsa' } } }, /token pemulihan telah kedaluwarsa/i],
    ['network failure', new Error('Network unavailable'), /gagal mengatur ulang kata sandi/i],
  ])('leaves the reset form open and ready to retry after %s', async (_failure, error, message) => {
    post.mockRejectedValueOnce(error)
    await openRecovery({ initialResetToken: 'link-token' })
    await fillPasswords('Password42')

    await submitRecovery()

    expect(dialog().get('[role="alert"]').text()).toMatch(message)
    expect(dialog().get('button[type="submit"]').element.disabled).toBe(false)
    expect(dialog().get('#reset-token').element.value).toBe('link-token')
    expect(wrapper.emitted('reset-complete')).toBeUndefined()
  })
})

describe('closing the password recovery dialog', () => {
  it('supports each dismissal control and removes the Escape handler when closed', async () => {
    await openRecovery()

    dispatchKey('Enter')
    await dialog().trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()

    dispatchKey('Escape')
    expect(wrapper.emitted('close')).toHaveLength(1)
    await dialog().get('[aria-label="Tutup pemulihan kata sandi"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(2)
    const cancel = dialog().findAll('button').find((button) => button.text() === 'Batal')
    await cancel.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(3)
    await clickBackdrop()
    expect(wrapper.emitted('close')).toHaveLength(4)

    await wrapper.setProps({ isOpen: false })
    dispatchKey('Escape')
    expect(wrapper.emitted('close')).toHaveLength(4)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('blocks dismissal while a password reset is pending and restores dismissal after completion', async () => {
    let completeReset
    post.mockReturnValueOnce(new Promise((resolve) => { completeReset = resolve }))
    await openRecovery({ initialResetToken: 'link-token' })
    await fillPasswords('Password42')

    await dialog().get('form').trigger('submit')

    const submit = dialog().get('button[type="submit"]')
    expect(submit.text()).toMatch(/menyimpan/i)
    expect(submit.element.disabled).toBe(true)
    expect(dialog().get('[aria-label="Tutup pemulihan kata sandi"]').element.disabled).toBe(true)
    dispatchKey('Escape')
    await clickBackdrop()
    expect(wrapper.emitted('close')).toBeUndefined()

    completeReset({ status: 200, data: { message: 'Kata sandi berhasil diperbarui' } })
    await flushPromises()

    expect(wrapper.emitted('reset-complete')).toHaveLength(1)
    expect(submit.element.disabled).toBe(false)
    dispatchKey('Escape')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
