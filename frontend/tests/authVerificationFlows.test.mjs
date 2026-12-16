import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { useAuthStore } from '../src/stores/auth.js'
import RegisterView from '../src/views/RegisterView.vue'
import VerifyEmailView from '../src/views/VerifyEmailView.vue'

const email = 'engineer@example.test'
const blankPage = { template: '<div />' }

async function mountAt(view, location) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: blankPage },
      { path: '/login', component: blankPage },
      { path: '/register', component: RegisterView },
      { path: '/verify-email', component: VerifyEmailView },
      { path: '/dashboard', component: blankPage },
      { path: '/admin/users', component: blankPage },
    ],
  })
  await router.push(location)

  const pinia = createPinia()
  const wrapper = mount(view, { global: { plugins: [pinia, router] } })
  return { wrapper, router, authStore: useAuthStore(pinia) }
}

async function mountRegistration(address = email) {
  const { wrapper } = await mountAt(RegisterView, '/register')
  await wrapper.get('#register-name').setValue('Studio Engineer')
  await wrapper.get('#register-email').setValue(address)
  await wrapper.get('#register-password').setValue('StudioPassword123')
  await flushPromises()
  return wrapper
}

function getButton(wrapper, label) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(button, `Expected button with label "${label}"`).toBeDefined()
  return button
}

function stubTurnstile() {
  window.turnstile = {
    render: vi.fn((_container, { action }) => `${action}-widget`),
    reset: vi.fn(),
    remove: vi.fn(),
  }
  return window.turnstile
}

function deferredResponse() {
  let resolve
  const response = new Promise((onResolve) => { resolve = onResolve })
  return { response, resolve }
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(axios, 'get').mockResolvedValue({ data: {} })
})

afterEach(() => {
  delete window.turnstile
  localStorage.clear()
  delete axios.defaults.headers.common.Authorization
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('registration email verification', () => {
  it('blocks a form submit until the security token is ready and shows progress during registration', async () => {
    const turnstile = stubTurnstile()
    vi.mocked(axios.get).mockResolvedValue({
      data: { turnstileEnabled: true, turnstileSiteKey: 'register-site-key' },
    })
    const request = deferredResponse()
    const post = vi.spyOn(axios, 'post').mockReturnValueOnce(request.response)
    const wrapper = await mountRegistration('Engineer@Example.Test')

    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toBe('Selesaikan verifikasi keamanan terlebih dahulu')
    expect(post).not.toHaveBeenCalled()

    const options = turnstile.render.mock.calls[0][1]
    expect(options.action).toBe('register')
    options.callback('register-token')
    await wrapper.get('form').trigger('submit')

    expect(post).toHaveBeenCalledWith('/api/v1/auth/register', {
      name: 'Studio Engineer',
      email: 'Engineer@Example.Test',
      password: 'StudioPassword123',
      turnstileToken: 'register-token',
    })
    expect(getButton(wrapper, 'Mendaftarkan Akun...').element.disabled).toBe(true)

    request.resolve({ status: 200, data: { requiresVerification: true } })
    await flushPromises()

    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.text()).toContain(email)
    expect(wrapper.text()).toContain('Tautan verifikasi telah dikirim ke email Anda.')
    expect(getButton(wrapper, 'Kirim Ulang Email Verifikasi').element.disabled).toBe(true)
  })

  it('shows a fallback message after a network error and allows signup to be retried', async () => {
    const post = vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce({ status: 202, data: { email } })
    const wrapper = await mountRegistration()

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Gagal mendaftar akun baru')
    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(false)

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(post).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Periksa Kotak Masuk Email Anda')
  })

  it('uses the default rate limit, counts down and re-enables resend at expiry', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const resend = deferredResponse()
    const post = vi.spyOn(axios, 'post')
      .mockResolvedValueOnce({ status: 202, data: { email } })
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockReturnValueOnce(resend.response)
    const wrapper = await mountRegistration()
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    await getButton(wrapper, 'Kirim Ulang Email Verifikasi').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Mohon tunggu 60 detik sebelum mengirim ulang email verifikasi.')
    const cooldownButton = getButton(wrapper, 'Kirim Ulang (60 dtk)')
    expect(cooldownButton.element.disabled).toBe(true)
    cooldownButton.element.click()
    expect(post).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(59_000)
    expect(getButton(wrapper, 'Kirim Ulang (1 dtk)').element.disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)

    const readyButton = getButton(wrapper, 'Kirim Ulang Email Verifikasi')
    expect(readyButton.element.disabled).toBe(false)
    await readyButton.trigger('click')
    expect(getButton(wrapper, 'Mengirim Ulang...').element.disabled).toBe(true)
    expect(post).toHaveBeenLastCalledWith('/api/v1/auth/resend-verification', { email })
    resend.resolve({ data: {} })
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toBe('Tautan verifikasi baru telah dikirim ke email Anda.')
    expect(getButton(wrapper, 'Kirim Ulang (60 dtk)').element.disabled).toBe(true)
    await getButton(wrapper, 'Gunakan Alamat Email Lain').trigger('click')
    expect(wrapper.get('form').exists()).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refreshes provider settings when resend requires a security token and recovers after solving it', async () => {
    const turnstile = stubTurnstile()
    vi.mocked(axios.get).mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce({
      data: { turnstileEnabled: true, turnstileSiteKey: 'resend-site-key' },
    })
    const post = vi.spyOn(axios, 'post')
      .mockResolvedValueOnce({ status: 202, data: { email } })
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 'turnstile_missing' } } })
      .mockResolvedValueOnce({ data: { message: 'Email verifikasi dikirim ulang' } })
    const wrapper = await mountRegistration()
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const resendButton = getButton(wrapper, 'Kirim Ulang Email Verifikasi')
    await resendButton.trigger('click')
    await flushPromises()

    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[role="alert"]').text()).toBe('Gagal mengirim ulang email verifikasi')
    expect(resendButton.element.disabled).toBe(true)
    const options = turnstile.render.mock.calls[0][1]
    expect(options.action).toBe('resend_verification')
    options.callback('resend-token')
    await flushPromises()
    await resendButton.trigger('click')
    await flushPromises()

    expect(post).toHaveBeenLastCalledWith('/api/v1/auth/resend-verification', { email, turnstileToken: 'resend-token' })
    expect(turnstile.reset).toHaveBeenCalledWith('resend_verification-widget')
    expect(wrapper.get('[role="status"]').text()).toBe('Email verifikasi dikirim ulang')
  })
})

describe('claiming an email verification link', () => {
  it('rejects ambiguous query tokens without sending a verification request', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue(new Error('Unexpected verification request'))
    const { wrapper, authStore } = await mountAt(VerifyEmailView, '/verify-email?token=one&token=two')

    expect(wrapper.get('[role="alert"]').text()).toContain('Token verifikasi tidak ditemukan')
    expect(wrapper.get('a[href="/register"]').text()).toBe('Daftar Ulang')
    expect(post).not.toHaveBeenCalled()
    expect(authStore.isAuthenticated).toBe(false)
  })

  it('retries a new query token after a network failure and starts the admin session with the default balance', async () => {
    const success = deferredResponse()
    const post = vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockReturnValueOnce(success.response)
    const { wrapper, router, authStore } = await mountAt(VerifyEmailView, '/verify-email?token=first-token')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toBe('Token verifikasi tidak valid atau telah kedaluwarsa')
    expect(authStore.isAuthenticated).toBe(false)

    await router.push({ query: { token: '  admin-token  ' } })
    expect(wrapper.get('[role="status"]').text()).toContain('Memverifikasi token email')
    expect(post).toHaveBeenNthCalledWith(2, '/api/v1/auth/verify-email', { token: 'admin-token' })

    const user = { id: 'admin-1', role: 'ADMIN' }
    const redirect = vi.spyOn(router, 'push').mockResolvedValueOnce(undefined)
    success.resolve({ data: { user, token: 'admin-session' } })
    await flushPromises()

    expect(authStore.user).toEqual(user)
    expect(authStore.token).toBe('admin-session')
    expect(authStore.walletBalance).toBe(5)
    expect(wrapper.get('[role="status"]').text()).toContain('Email berhasil diverifikasi.')
    expect(redirect).toHaveBeenCalledWith('/admin/users')
  })
})
