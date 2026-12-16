// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import axios from 'axios'

import RegisterView from '../src/views/RegisterView.vue'
import LoginView from '../src/views/LoginView.vue'
import ForgotPasswordModal from '../src/components/auth/ForgotPasswordModal.vue'
import AppNavbar from '../src/components/AppNavbar.vue'
import appRouter from '../src/router/index.js'
import { useAuthStore } from '../src/stores/auth.js'

function makeTestRouter(initialPath = '/') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/login', component: LoginView },
      { path: '/register', component: RegisterView },
      { path: '/dashboard', component: { template: '<div>Dashboard</div>' } },
      { path: '/workbench', component: { template: '<div>Workbench</div>' } },
      { path: '/billing', component: { template: '<div>Billing</div>' } },
      { path: '/admin/users', component: { template: '<div>Admin</div>' } }
    ]
  })
  router.push(initialPath)
  return router
}

describe('Frontend Verification, Recovery & OAuth-Ready Guards', () => {
  let pinia

  beforeEach(() => {
    localStorage.clear()
    delete axios.defaults.headers.common['Authorization']
    pinia = createPinia()
    setActivePinia(pinia)
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('Task 3.1: RegisterView renders check-inbox state on 202 requiresVerification and enforces resend cooldown on 429', async () => {
    const router = makeTestRouter('/register')
    await router.isReady()

    const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (url) => {
      if (url === '/api/v1/auth/register') {
        return {
          status: 202,
          data: {
            requiresVerification: true,
            email: 'engineer@polaris.test',
            message: 'Tautan verifikasi telah dikirim ke email Anda.'
          }
        }
      }
      if (url === '/api/v1/auth/resend-verification') {
        const err = new Error('Too Many Requests')
        err.response = {
          status: 429,
          data: {
            error: 'Mohon tunggu 42 detik sebelum meminta email verifikasi baru.',
            retryAfterSeconds: 42
          }
        }
        throw err
      }
      throw new Error(`Unexpected POST ${url}`)
    })

    const wrapper = mount(RegisterView, {
      global: {
        plugins: [pinia, router]
      }
    })

    await wrapper.find('#register-name').setValue('Studio Engineer')
    await wrapper.find('#register-email').setValue('engineer@polaris.test')
    await wrapper.find('#register-password').setValue('ValidPass123!')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const authStore = useAuthStore()
    expect(authStore.token).toBeNull()
    expect(router.currentRoute.value.path).toBe('/register')
    expect(wrapper.text()).toContain('engineer@polaris.test')
    expect(wrapper.text()).toMatch(/60 menit/i)

    const resendBtn = wrapper.findAll('button').find((b) =>
      b.text().includes('Kirim Ulang Email Verifikasi')
    )
    expect(resendBtn).toBeTruthy()

    await resendBtn.trigger('click')
    await flushPromises()

    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/resend-verification', {
      email: 'engineer@polaris.test'
    })
    expect(wrapper.text()).toMatch(/42/)
    expect(resendBtn.attributes('disabled')).toBeDefined()
  })

  it('Task 3.2: router exposes /verify-email and VerifyEmailView claims token into authStore + /dashboard', async () => {
    const verifyRoute = appRouter.getRoutes().find((r) => r.path === '/verify-email')
    expect(verifyRoute).toBeTruthy()

    const { default: VerifyEmailView } = await import('../src/views/VerifyEmailView.vue')

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/login', component: { template: '<div />' } },
        { path: '/register', component: { template: '<div />' } },
        { path: '/verify-email', component: VerifyEmailView },
        { path: '/dashboard', component: { template: '<div>Dashboard</div>' } }
      ]
    })
    await router.push('/verify-email?token=verify-tok-abc123')
    await router.isReady()

    vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 200,
      data: {
        message: 'Email berhasil diverifikasi.',
        token: 'jwt-verified-123',
        user: {
          id: 'user-verified-1',
          name: 'Verified User',
          email: 'verified@polaris.test',
          role: 'AUDIO_ENGINEER',
          hasPassword: true,
          emailVerified: true
        },
        wallet: { balance: 5 }
      }
    })

    const pushSpy = vi.spyOn(router, 'push')

    mount(VerifyEmailView, {
      global: {
        plugins: [pinia, router]
      }
    })
    await flushPromises()

    const authStore = useAuthStore()
    expect(axios.post).toHaveBeenCalledWith('/api/v1/auth/verify-email', {
      token: 'verify-tok-abc123'
    })
    expect(authStore.token).toBe('jwt-verified-123')
    expect(authStore.walletBalance).toBe(5)
    expect(pushSpy).toHaveBeenCalledWith('/dashboard')
  })

  it('Task 3.2b: VerifyEmailView handles invalid or expired tokens with clear error UI', async () => {
    const { default: VerifyEmailView } = await import('../src/views/VerifyEmailView.vue')

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login', component: { template: '<div />' } },
        { path: '/register', component: { template: '<div />' } },
        { path: '/verify-email', component: VerifyEmailView },
        { path: '/dashboard', component: { template: '<div />' } }
      ]
    })
    await router.push('/verify-email?token=expired-tok-999')
    await router.isReady()

    const err = new Error('Bad Request')
    err.response = {
      status: 400,
      data: { error: 'Token verifikasi tidak valid atau telah kedaluwarsa' }
    }
    vi.spyOn(axios, 'post').mockRejectedValueOnce(err)

    const wrapper = mount(VerifyEmailView, {
      global: {
        plugins: [pinia, router]
      }
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Token verifikasi tidak valid atau telah kedaluwarsa')
    expect(wrapper.find('a[href="/register"]').exists() || wrapper.text().includes('Daftar')).toBe(true)
  })

  it('Task 3.3: ForgotPasswordModal stays on inbox confirmation without resetToken JSON and LoginView opens modal from ?resetToken=', async () => {
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValueOnce({
      data: {
        message: 'Tautan pemulihan kata sandi telah dikirim ke email Anda. Silakan periksa kotak masuk.'
      }
    })

    const modalWrapper = mount(ForgotPasswordModal, {
      props: {
        isOpen: true,
        initialEmail: 'engineer@polaris.test'
      },
      global: {
        stubs: {
          Teleport: true
        }
      }
    })

    await modalWrapper.find('form').trigger('submit')
    await flushPromises()

    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/forgot-password', {
      email: 'engineer@polaris.test'
    })
    expect(modalWrapper.text()).toContain('Tautan pemulihan kata sandi telah dikirim')
    expect(modalWrapper.find('#reset-token').exists()).toBe(false)

    const loginRouter = makeTestRouter('/login?resetToken=email-reset-token-xyz')
    await loginRouter.isReady()

    const loginWrapper = mount(LoginView, {
      global: {
        plugins: [pinia, loginRouter],
        stubs: {
          Teleport: true
        }
      }
    })
    await flushPromises()

    const resetTokenInput = loginWrapper.find('#reset-token')
    expect(resetTokenInput.exists()).toBe(true)
    expect(resetTokenInput.element.value).toBe('email-reset-token-xyz')
  })

  it('clears the reset link token on dismissal and opens a fresh password recovery form', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: {} })
    const router = makeTestRouter('/login?resetToken=one-time-token&source=email')
    await router.isReady()
    const wrapper = mount(LoginView, {
      global: { plugins: [pinia, router], stubs: { Teleport: true } },
    })
    try {
      await flushPromises()
      expect(wrapper.get('#reset-token').element.value).toBe('one-time-token')
      await wrapper.get('[aria-label="Tutup pemulihan kata sandi"]').trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.query).toEqual({ source: 'email' })
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false)

      const forgotPassword = wrapper.findAll('button').find((button) => button.text() === 'Lupa kata sandi?')
      await forgotPassword.trigger('click')
      expect(wrapper.get('[role="dialog"] [role="tab"][aria-selected="true"]').text()).toContain('Minta Token')
      expect(wrapper.find('#reset-token').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('Task 3.4: AppNavbar guards change-password tab when authStore.user.hasPassword === false', async () => {
    const authStore = useAuthStore()
    authStore.setAuth(
      {
        id: 'oauth-u1',
        name: 'OAuth Engineer',
        email: 'oauth@polaris.test',
        role: 'AUDIO_ENGINEER',
        hasPassword: false,
        emailVerified: true
      },
      'jwt-oauth-1',
      5
    )

    const router = makeTestRouter('/dashboard')
    await router.isReady()

    const wrapper = mount(AppNavbar, {
      global: {
        plugins: [pinia, router],
        stubs: {
          Teleport: true
        }
      }
    })

    // Open account dropdown & settings modal
    await wrapper.find('button[aria-haspopup="menu"]').trigger('click')
    const settingsBtn = wrapper.findAll('button').find((b) => b.text().includes('Pengaturan Akun'))
    expect(settingsBtn).toBeTruthy()
    await settingsBtn.trigger('click')

    const securityTabBtn = wrapper.findAll('button').find((b) => b.text().includes('Ubah Kata Sandi'))
    expect(securityTabBtn).toBeTruthy()
    await securityTabBtn.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toMatch(/belum memiliki kata sandi lokal/i)
    expect(wrapper.find('input[placeholder="••••••••"]').exists()).toBe(false)
  })

  it('LoginView routes engineer vs admin, handles errors, and toggles password visibility', async () => {
    const engineerRouter = makeTestRouter('/login')
    await engineerRouter.isReady()
    const pushEngineerSpy = vi.spyOn(engineerRouter, 'push')

    vi.spyOn(axios, 'post').mockResolvedValueOnce({
      data: {
        user: { id: 'eng-1', email: 'mix@example.test', role: 'AUDIO_ENGINEER' },
        token: 'tok-eng',
        wallet: { balance: 14 }
      }
    })

    const w1 = mount(LoginView, {
      global: { plugins: [pinia, engineerRouter], stubs: { Teleport: true } }
    })
    await w1.find('#login-email').setValue('mix@example.test')
    await w1.find('#login-password').setValue('safe-pass-1')
    await w1.find('#remember-me').setValue(true)
    await w1.find('form').trigger('submit')
    await flushPromises()

    const auth = useAuthStore()
    expect(auth.token).toBe('tok-eng')
    expect(auth.walletBalance).toBe(14)
    expect(pushEngineerSpy).toHaveBeenCalledWith('/dashboard')

    const pwInput = w1.find('#login-password')
    await w1.find('[aria-label="Tampilkan kata sandi"]').trigger('click')
    expect(pwInput.attributes('type')).toBe('text')

    vi.spyOn(axios, 'post').mockRejectedValueOnce({
      response: { data: { error: 'Invalid credentials' } }
    })
    await w1.find('form').trigger('submit')
    await flushPromises()
    expect(w1.find('[role="alert"]').text()).toContain('Invalid credentials')

    vi.spyOn(axios, 'post').mockRejectedValueOnce(new Error('network unavailable'))
    await w1.get('form').trigger('submit')
    await flushPromises()
    expect(w1.get('[role="alert"]').text()).toContain('Gagal login ke sistem')

    const adminRouter = makeTestRouter('/login')
    await adminRouter.isReady()
    const pushAdminSpy = vi.spyOn(adminRouter, 'push')
    vi.spyOn(axios, 'post').mockResolvedValueOnce({
      data: {
        user: { id: 'adm-1', email: 'admin@example.test', role: 'ADMIN' },
        token: 'tok-adm',
        wallet: { balance: 0 }
      }
    })
    const w2 = mount(LoginView, {
      global: { plugins: [pinia, adminRouter], stubs: { Teleport: true } }
    })
    await w2.find('#login-email').setValue('admin@example.test')
    await w2.find('#login-password').setValue('password-1')
    await w2.find('form').trigger('submit')
    await flushPromises()
    expect(pushAdminSpy).toHaveBeenCalledWith('/admin/users')
  })

  it('RegisterView renders API errors and toggles password visibility', async () => {
    const router = makeTestRouter('/register')
    await router.isReady()
    const pushSpy = vi.spyOn(router, 'push')

    vi.spyOn(axios, 'post').mockRejectedValueOnce({
      response: { status: 409, data: { error: 'Email already registered' } }
    })

    const wrapper = mount(RegisterView, {
      global: { plugins: [pinia, router] }
    })
    const pw = wrapper.find('#register-password')
    await wrapper.find('[aria-label="Tampilkan kata sandi"]').trigger('click')
    expect(pw.attributes('type')).toBe('text')
    await wrapper.find('[aria-label="Sembunyikan kata sandi"]').trigger('click')
    expect(pw.attributes('type')).toBe('password')

    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('Email already registered')
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('Task 3.1: router exposes /auth/google/callback and GoogleCallbackView exchanges code into authStore', async () => {
    const cbRoute = appRouter.getRoutes().find((r) => r.path === '/auth/google/callback')
    expect(cbRoute).toBeTruthy()

    const { default: GoogleCallbackView } = await import('../src/views/GoogleCallbackView.vue')

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/login', component: { template: '<div />' } },
        { path: '/auth/google/callback', component: GoogleCallbackView },
        { path: '/dashboard', component: { template: '<div>Dashboard</div>' } },
        { path: '/admin/users', component: { template: '<div>Admin</div>' } }
      ]
    })
    await router.push('/auth/google/callback?code=opaque-code-abc')
    await router.isReady()

    vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 200,
      data: {
        token: 'jwt-google-123',
        user: {
          id: 'g-user-1',
          name: 'Google Engineer',
          email: 'google@polaris.test',
          role: 'AUDIO_ENGINEER',
          hasPassword: false,
          emailVerified: true
        },
        wallet: { balance: 5 }
      }
    })
    const pushSpy = vi.spyOn(router, 'push')

    mount(GoogleCallbackView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()

    const authStore = useAuthStore()
    expect(axios.post).toHaveBeenCalledWith('/api/v1/auth/google/exchange', {
      code: 'opaque-code-abc'
    })
    expect(authStore.token).toBe('jwt-google-123')
    expect(authStore.walletBalance).toBe(5)
    expect(pushSpy).toHaveBeenCalledWith('/dashboard')
  })

  it('Task 3.1b: GoogleCallbackView shows error state when exchange code is missing or rejected', async () => {
    const { default: GoogleCallbackView } = await import('../src/views/GoogleCallbackView.vue')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/login', component: { template: '<div />' } },
        { path: '/auth/google/callback', component: GoogleCallbackView },
        { path: '/dashboard', component: { template: '<div>Dashboard</div>' } }
      ]
    })
    await router.push('/auth/google/callback')
    await router.isReady()

    const wrapper = mount(GoogleCallbackView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()

    expect(wrapper.find('[role="alert"]').text()).toMatch(/kode otorisasi/i)
    expect(wrapper.find('a[href="/login"]').exists() || wrapper.text().includes('Kembali')).toBe(true)
  })

  it('Task 3.2: LoginView and RegisterView show Google OAuth CTA when enabled, hide when disabled, and display oauthError', async () => {
    const getSpy = vi.spyOn(axios, 'get').mockResolvedValue({
      data: { googleEnabled: true }
    })

    const loginRouter = makeTestRouter('/login?oauthError=suspended')
    await loginRouter.isReady()

    const loginWrapper = mount(LoginView, {
      global: {
        plugins: [pinia, loginRouter],
        stubs: { Teleport: true }
      }
    })
    await flushPromises()

    expect(getSpy).toHaveBeenCalledWith('/api/v1/auth/providers')
    expect(loginWrapper.find('[role="alert"]').text()).toMatch(/ditangguhkan/i)
    const loginGoogleLink = loginWrapper.find('a[href="/api/v1/auth/google"]')
    expect(loginGoogleLink.exists()).toBe(true)
    expect(loginGoogleLink.text()).toContain('Masuk dengan Google')

    const regRouter = makeTestRouter('/register')
    await regRouter.isReady()
    const regWrapper = mount(RegisterView, {
      global: { plugins: [pinia, regRouter] }
    })
    await flushPromises()
    const regGoogleLink = regWrapper.find('a[href="/api/v1/auth/google"]')
    expect(regGoogleLink.exists()).toBe(true)
    expect(regGoogleLink.text()).toContain('Daftar dengan Google')

    getSpy.mockResolvedValueOnce({ data: { googleEnabled: false } })
    const disabledLoginRouter = makeTestRouter('/login')
    await disabledLoginRouter.isReady()
    const disabledWrapper = mount(LoginView, {
      global: {
        plugins: [pinia, disabledLoginRouter],
        stubs: { Teleport: true }
      }
    })
    await flushPromises()
    expect(disabledWrapper.find('a[href="/api/v1/auth/google"]').exists()).toBe(false)
  })

  it('Review fixes: GoogleCallbackView guards route exit, redirects ADMIN, renders exchange rejection, and upgrades guest sessions', async () => {
    const { default: GoogleCallbackView } = await import('../src/views/GoogleCallbackView.vue')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/login', component: { template: '<div />' } },
        { path: '/auth/google/callback', component: GoogleCallbackView },
        { path: '/dashboard', component: { template: '<div>Dashboard</div>' } },
        { path: '/admin/users', component: { template: '<div>Admin</div>' } }
      ]
    })
    await router.push('/auth/google/callback?code=admin-code-1')
    await router.isReady()

    const pushSpy = vi.spyOn(router, 'push')
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 200,
      data: {
        token: 'jwt-admin-google',
        user: { id: 'adm-g', name: 'Admin Google', email: 'adm@polaris.test', role: 'ADMIN' },
        wallet: { balance: 0 }
      }
    })

    const w1 = mount(GoogleCallbackView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()
    expect(pushSpy).toHaveBeenCalledWith('/admin/users')
    expect(postSpy).toHaveBeenCalledTimes(1)
    expect(w1.find('[role="alert"]').exists()).toBe(false)

    // Navigating away transitions route.query.code to undefined; watcher must NOT mark error
    await router.push('/dashboard')
    await flushPromises()
    expect(postSpy).toHaveBeenCalledTimes(1)
    expect(w1.find('[role="alert"]').exists()).toBe(false)

    // Backend rejection renders returned error cleanly
    await router.push('/auth/google/callback?code=bad-code-403')
    postSpy.mockRejectedValueOnce({
      response: { status: 403, data: { error: 'Akun Anda telah ditangguhkan oleh administrator.' } }
    })
    const w2 = mount(GoogleCallbackView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()
    expect(w2.find('[role="alert"]').text()).toContain('ditangguhkan')

    // Guest-to-Google session upgrade replaces guest authStore state
    const authStore = useAuthStore()
    authStore.setAuth({ id: 'guest-id', email: 'guest@polaris.audio', isGuest: true }, 'guest-jwt', 3)
    await router.push('/auth/google/callback?code=upgrade-code')
    postSpy.mockResolvedValueOnce({
      status: 200,
      data: {
        token: 'perm-google-jwt',
        user: { id: 'u-perm', email: 'perm@polaris.test', role: 'AUDIO_ENGINEER', isGuest: false },
        wallet: { balance: 5 }
      }
    })
    mount(GoogleCallbackView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()
    expect(authStore.token).toBe('perm-google-jwt')
    expect(authStore.isGuest).toBe(false)
    expect(authStore.walletBalance).toBe(5)
  })

  it('Review fixes: GoogleOAuthButton hides on API failure, LoginView clears stale oauthError on reset/query update, and router preserves ?oauthError=', async () => {
    vi.spyOn(axios, 'get').mockRejectedValueOnce(new Error('network down'))
    const loginRouter = makeTestRouter('/login?oauthError=unknown_code_xyz')
    await loginRouter.isReady()

    const wrapper = mount(LoginView, {
      global: {
        plugins: [pinia, loginRouter],
        stubs: { Teleport: true }
      }
    })
    await flushPromises()

    expect(wrapper.find('a[href="/api/v1/auth/google"]').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').text()).toMatch(/gagal/i)

    // Reset complete clears stale oauthError alert
    const resetModal = wrapper.findComponent(ForgotPasswordModal)
    resetModal.vm.$emit('reset-complete', { email: 'user@polaris.test', message: 'Kata sandi diperbarui' })
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Kata sandi diperbarui')

    // Navigating back to /login?oauthError=suspended and then /login clears oauthError cleanly
    await loginRouter.push('/login?oauthError=suspended')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toMatch(/ditangguhkan/i)
    await loginRouter.push('/login')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)

    // App router allows permanent user to view /login?oauthError=suspended without bouncing to /dashboard
    const authStore = useAuthStore()
    authStore.setAuth({ id: 'u-1', email: 'u1@polaris.test', role: 'AUDIO_ENGINEER', isGuest: false }, 'perm-jwt', 5)
    await appRouter.push('/login?oauthError=suspended')
    expect(appRouter.currentRoute.value.path).toBe('/login')
    expect(appRouter.currentRoute.value.query.oauthError).toBe('suspended')
  })
})

describe('Cloudflare Turnstile Composable & Widget', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    delete window.turnstile
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  afterEach(() => {
    delete window.turnstile
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  it('Turnstile Task 3.1: deduplicates concurrent /providers requests and manages explicit light TurnstileWidget lifecycle', async () => {
    const { loadAuthProviders } = await import('../src/composables/useAuthProviders.js')
    const { default: TurnstileWidget } = await import('../src/components/auth/TurnstileWidget.vue')

    const getSpy = vi.spyOn(axios, 'get').mockResolvedValue({
      data: {
        googleEnabled: true,
        turnstileEnabled: true,
        turnstileSiteKey: '1x00000000000000000000AA'
      }
    })

    const [p1, p2] = await Promise.all([loadAuthProviders(), loadAuthProviders()])
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(p1).toEqual({
      googleEnabled: true,
      turnstileEnabled: true,
      turnstileSiteKey: '1x00000000000000000000AA'
    })
    expect(p2).toEqual(p1)

    let capturedOptions = null
    window.turnstile = {
      render: vi.fn((_el, opts) => {
        capturedOptions = opts
        return 'widget-123'
      }),
      reset: vi.fn(),
      remove: vi.fn()
    }

    const wrapper = mount(TurnstileWidget, {
      props: {
        siteKey: '1x00000000000000000000AA',
        action: 'login',
        modelValue: ''
      }
    })
    await flushPromises()

    expect(window.turnstile.render).toHaveBeenCalledTimes(1)
    expect(capturedOptions.sitekey).toBe('1x00000000000000000000AA')
    expect(capturedOptions.action).toBe('login')
    expect(capturedOptions.theme).toBe('light')
    expect(capturedOptions.appearance).toBe('always')
    expect(capturedOptions.size).toBe('flexible')

    capturedOptions.callback('cf-solved-token-1')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['cf-solved-token-1'])

    capturedOptions['expired-callback']()
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])

    capturedOptions.callback('cf-solved-token-2')
    wrapper.vm.reset()
    expect(window.turnstile.reset).toHaveBeenCalledWith('widget-123')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])

    wrapper.unmount()
    expect(window.turnstile.remove).toHaveBeenCalledWith('widget-123')
  })

  it('Turnstile Task 3.2: LoginView, RegisterView, and ForgotPasswordModal enforce Turnstile tokens when enabled and reset after submit', async () => {
    const callbacks = []
    window.turnstile = {
      render: vi.fn((_el, opts) => {
        const id = `w-${callbacks.length + 1}`
        callbacks.push({ id, opts })
        return id
      }),
      reset: vi.fn(),
      remove: vi.fn()
    }

    vi.spyOn(axios, 'get').mockResolvedValue({
      data: {
        googleEnabled: false,
        turnstileEnabled: true,
        turnstileSiteKey: '1x00000000000000000000AA'
      }
    })

    const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (url) => {
      if (url === '/api/v1/auth/login') {
        const err = new Error('Invalid')
        err.response = { status: 401, data: { error: 'Kredensial salah' } }
        throw err
      }
      if (url === '/api/v1/auth/forgot-password') {
        return { data: { message: 'Tautan pemulihan terkirim' } }
      }
      if (url === '/api/v1/auth/register') {
        return {
          status: 202,
          data: { requiresVerification: true, email: 'turn@polaris.test', message: 'Cek inbox' }
        }
      }
      if (url === '/api/v1/auth/resend-verification') {
        return { data: { message: 'Email verifikasi dikirim ulang' } }
      }
      return { data: {} }
    })

    // 1. LoginView
    const loginRouter = makeTestRouter('/login')
    await loginRouter.isReady()
    const loginWrapper = mount(LoginView, {
      global: { plugins: [createPinia(), loginRouter], stubs: { Teleport: true } }
    })
    await flushPromises()

    const loginBtn = loginWrapper.find('button[type="submit"]')
    expect(loginBtn.attributes('disabled')).toBeDefined()
    const loginEntry = callbacks.find((c) => c.opts.action === 'login')
    expect(loginEntry).toBeTruthy()
    await loginWrapper.get('form').trigger('submit')
    expect(postSpy).not.toHaveBeenCalled()
    expect(loginWrapper.get('[role="alert"]').text()).toContain('Selesaikan verifikasi keamanan terlebih dahulu')
    loginEntry.opts.callback('tok-login-1')
    await flushPromises()
    expect(loginBtn.attributes('disabled')).toBeUndefined()

    await loginWrapper.find('#login-email').setValue('u@polaris.test')
    await loginWrapper.find('#login-password').setValue('Password123!')
    await loginWrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/login', {
      email: 'u@polaris.test',
      password: 'Password123!',
      rememberMe: false,
      turnstileToken: 'tok-login-1'
    })
    expect(window.turnstile.reset).toHaveBeenCalledWith(loginEntry.id)
    expect(loginWrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // 2. ForgotPasswordModal Step 1
    const modalWrapper = mount(ForgotPasswordModal, {
      props: { isOpen: true, initialEmail: 'forgot@polaris.test' },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } }
    })
    await flushPromises()
    const { default: TurnstileWidget } = await import('../src/components/auth/TurnstileWidget.vue')
    const forgotEntries = callbacks.filter((c) => c.opts.action === 'forgot_password')
    expect(forgotEntries).toHaveLength(1)
    const forgotEntry = forgotEntries[0]
    expect(modalWrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
    forgotEntry.opts.callback('tok-forgot-1')
    await flushPromises()
    expect(modalWrapper.findComponent(TurnstileWidget).emitted('update:modelValue')).toEqual([[''], ['tok-forgot-1']])
    expect(modalWrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined()

    await modalWrapper.find('form').trigger('submit.prevent')
    await flushPromises()
    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/forgot-password', {
      email: 'forgot@polaris.test',
      turnstileToken: 'tok-forgot-1'
    })
    expect(window.turnstile.reset).toHaveBeenCalledWith(forgotEntry.id)

    // 3. RegisterView signup + resend-verification
    const regRouter = makeTestRouter('/register')
    await regRouter.isReady()
    const regWrapper = mount(RegisterView, {
      global: { plugins: [createPinia(), regRouter] }
    })
    await flushPromises()
    const regEntry = callbacks.find((c) => c.opts.action === 'register')
    expect(regEntry).toBeTruthy()
    expect(regWrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
    regEntry.opts.callback('tok-reg-1')
    await flushPromises()

    await regWrapper.find('#register-name').setValue('Tester')
    await regWrapper.find('#register-email').setValue('turn@polaris.test')
    await regWrapper.find('#register-password').setValue('Password123!')
    await regWrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/register', {
      name: 'Tester',
      email: 'turn@polaris.test',
      password: 'Password123!',
      turnstileToken: 'tok-reg-1'
    })

    const resendEntry = callbacks.find((c) => c.opts.action === 'resend_verification')
    expect(resendEntry).toBeTruthy()
    const resendBtn = regWrapper.findAll('button').find((b) => b.text().includes('Kirim Ulang'))
    expect(resendBtn.attributes('disabled')).toBeDefined()
    resendEntry.opts.callback('tok-resend-1')
    await flushPromises()

    await resendBtn.trigger('click')
    await flushPromises()
    expect(postSpy).toHaveBeenCalledWith('/api/v1/auth/resend-verification', {
      email: 'turn@polaris.test',
      turnstileToken: 'tok-resend-1'
    })
    expect(window.turnstile.reset).toHaveBeenCalledWith(resendEntry.id)
  })
})

describe('Review Fixes: Turnstile Script Loader Validation, Race Guards, Recovery & Modal Transitions', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    delete window.turnstile
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  afterEach(() => {
    delete window.turnstile
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  it('handles malformed Turnstile script without window.turnstile.render cleanly and recovers on subsequent mount', async () => {
    const { default: TurnstileWidget } = await import('../src/components/auth/TurnstileWidget.vue')

    const w1 = mount(TurnstileWidget, {
      props: { siteKey: '1x00000000000000000000AA', action: 'login', modelValue: '' }
    })
    await flushPromises()

    const injectedScript = document.head.querySelector('script[data-polaris-turnstile="true"]')
    expect(injectedScript).toBeTruthy()

    // Script loads (e.g. captive portal HTML 200) without defining window.turnstile.render
    injectedScript.dispatchEvent(new Event('load'))
    await flushPromises()

    expect(w1.text()).toMatch(/gagal dimuat/i)
    expect(w1.emitted('error')?.at(-1)).toEqual(['script-load-failed'])
    expect(document.head.querySelector('script[data-polaris-turnstile="true"]')).toBeNull()
    w1.unmount()

    // Second mount recovers once valid script loads
    const w2 = mount(TurnstileWidget, {
      props: { siteKey: '1x00000000000000000000AA', action: 'login', modelValue: '' }
    })
    await flushPromises()
    const secondScript = document.head.querySelector('script[data-polaris-turnstile="true"]')
    expect(secondScript).toBeTruthy()
    window.turnstile = {
      render: vi.fn(() => 'w-recovered'),
      reset: vi.fn(),
      remove: vi.fn()
    }
    secondScript.dispatchEvent(new Event('load'))
    await flushPromises()
    expect(window.turnstile.render).toHaveBeenCalledTimes(1)
    expect(w2.text()).not.toMatch(/gagal dimuat/i)
    w2.unmount()
  })

  it('guards async renderWidget race and undefined widgetId returns', async () => {
    const { default: TurnstileWidget } = await import('../src/components/auth/TurnstileWidget.vue')

    const wrapper = mount(TurnstileWidget, {
      props: { siteKey: 'key-1', action: 'login', modelValue: '' }
    })
    await flushPromises()

    // Rapidly switch action while script is still loading
    await wrapper.setProps({ action: 'register' })
    const script = document.head.querySelector('script[data-polaris-turnstile="true"]')
    expect(script).toBeTruthy()

    // Simulate render returning undefined (failure)
    window.turnstile = {
      render: vi.fn(() => undefined),
      reset: vi.fn(),
      remove: vi.fn()
    }
    script.dispatchEvent(new Event('load'))
    await flushPromises()

    // Only latest render call executed (no double-render leak) and reset/remove skip undefined IDs
    expect(window.turnstile.render).toHaveBeenCalledTimes(1)
    expect(window.turnstile.render.mock.calls[0][1].action).toBe('register')
    wrapper.vm.reset()
    wrapper.unmount()
    expect(window.turnstile.reset).not.toHaveBeenCalled()
    expect(window.turnstile.remove).not.toHaveBeenCalled()
  })

  it('recovers from transient /providers outage via refreshProviders on 400 turnstile_missing across LoginView, RegisterView, and ForgotPasswordModal', async () => {
    const rendered = []
    window.turnstile = {
      render: vi.fn((_el, opts) => {
        const id = `rec-${rendered.length + 1}`
        rendered.push({ id, opts })
        return id
      }),
      reset: vi.fn(),
      remove: vi.fn()
    }

    const getSpy = vi.spyOn(axios, 'get')
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({
        data: { googleEnabled: false, turnstileEnabled: true, turnstileSiteKey: '1x00000000000000000000AA' }
      })

    vi.spyOn(axios, 'post').mockImplementation(async () => {
      const err = new Error('Missing turnstile')
      err.response = { status: 400, data: { error: 'Verifikasi keamanan wajib diselesaikan', code: 'turnstile_missing' } }
      throw err
    })

    const loginRouter = makeTestRouter('/login')
    await loginRouter.isReady()
    const w = mount(LoginView, {
      global: { plugins: [createPinia(), loginRouter], stubs: { Teleport: true } }
    })
    await flushPromises()

    expect(rendered).toHaveLength(0)
    await w.find('#login-email').setValue('u@polaris.test')
    await w.find('#login-password').setValue('Password123!')
    await w.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(rendered.some((r) => r.opts.action === 'login')).toBe(true)
    w.unmount()

    // RegisterView recovers from transient /providers failure on 400 turnstile_missing
    getSpy.mockReset()
    getSpy
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({
        data: { googleEnabled: false, turnstileEnabled: true, turnstileSiteKey: '1x00000000000000000000AA' }
      })
    const regRouter = makeTestRouter('/register')
    await regRouter.isReady()
    const regW = mount(RegisterView, { global: { plugins: [createPinia(), regRouter] } })
    await flushPromises()
    await regW.find('#register-name').setValue('Tester')
    await regW.find('#register-email').setValue('u@polaris.test')
    await regW.find('#register-password').setValue('Password123!')
    await regW.find('form').trigger('submit.prevent')
    await flushPromises()
    expect(rendered.some((r) => r.opts.action === 'register')).toBe(true)
    regW.unmount()

    // ForgotPasswordModal recovers from transient /providers failure on 400 turnstile_missing
    getSpy.mockReset()
    getSpy
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({
        data: { googleEnabled: false, turnstileEnabled: true, turnstileSiteKey: '1x00000000000000000000AA' }
      })
    const modalW = mount(ForgotPasswordModal, {
      props: { isOpen: true, initialEmail: 'u@polaris.test' },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } }
    })
    await flushPromises()
    await modalW.find('form').trigger('submit.prevent')
    await flushPromises()
    expect(rendered.some((r) => r.opts.action === 'forgot_password')).toBe(true)
    modalW.unmount()
  })

  it('handles ForgotPasswordModal step switches/reopen and RegisterView email-switch reset cleanly', async () => {
    const events = []
    window.turnstile = {
      render: vi.fn((_el, opts) => {
        const id = `tr-${events.length + 1}`
        events.push({ type: 'render', id, action: opts.action, cb: opts.callback })
        return id
      }),
      reset: vi.fn((id) => events.push({ type: 'reset', id })),
      remove: vi.fn((id) => events.push({ type: 'remove', id }))
    }
    vi.spyOn(axios, 'get').mockResolvedValue({
      data: { googleEnabled: false, turnstileEnabled: true, turnstileSiteKey: '1x00000000000000000000AA' }
    })
    vi.spyOn(axios, 'post').mockResolvedValue({
      status: 202,
      data: { requiresVerification: true, email: 'step@polaris.test', message: 'Cek inbox' }
    })

    const modal = mount(ForgotPasswordModal, {
      props: { isOpen: true, initialEmail: 'step@polaris.test' },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } }
    })
    await flushPromises()
    const firstModalWidget = events.find((e) => e.type === 'render' && e.action === 'forgot_password')
    expect(firstModalWidget).toBeTruthy()

    // Switch Step 1 -> Step 2 removes widget; back to Step 1 mounts fresh widget
    const tab2 = modal.findAll('button[role="tab"]').find((b) => b.text().includes('2.'))
    await tab2.trigger('click')
    await flushPromises()
    expect(events.some((e) => e.type === 'remove' && e.id === firstModalWidget.id)).toBe(true)

    const tab1 = modal.findAll('button[role="tab"]').find((b) => b.text().includes('1.'))
    await tab1.trigger('click')
    await flushPromises()
    expect(events.filter((e) => e.type === 'render' && e.action === 'forgot_password')).toHaveLength(2)
    modal.unmount()

    // RegisterView: register -> pending resend -> "Gunakan Alamat Email Lain" -> clean signup widget
    const regRouter = makeTestRouter('/register')
    await regRouter.isReady()
    const reg = mount(RegisterView, { global: { plugins: [createPinia(), regRouter] } })
    await flushPromises()
    const reg1 = events.find((e) => e.type === 'render' && e.action === 'register')
    reg1.cb('tok-1')
    await flushPromises()
    await reg.find('#register-name').setValue('Tester')
    await reg.find('#register-email').setValue('step@polaris.test')
    await reg.find('#register-password').setValue('Password123!')
    await reg.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(events.some((e) => e.type === 'render' && e.action === 'resend_verification')).toBe(true)
    const changeEmailBtn = reg.findAll('button').find((b) => b.text().includes('Gunakan Alamat Email Lain'))
    await changeEmailBtn.trigger('click')
    await flushPromises()
    expect(events.filter((e) => e.type === 'render' && e.action === 'register')).toHaveLength(2)
    reg.unmount()
  })
})
