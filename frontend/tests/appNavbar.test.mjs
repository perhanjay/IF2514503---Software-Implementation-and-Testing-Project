import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppNavbar from '../src/components/AppNavbar.vue'
import { useAuthStore } from '../src/stores/auth.js'

vi.mock('axios', () => ({
  default: { patch: vi.fn(), post: vi.fn(), defaults: { headers: { common: {} } } },
}))

const engineer = {
  id: 'user-1',
  name: 'Ari Engineer',
  email: 'ari@example.test',
  role: 'AUDIO_ENGINEER',
  hasPassword: true,
}
const guest = { id: 'guest-1', name: 'Guest', role: 'AUDIO_ENGINEER', isGuest: true }
const admin = { ...engineer, id: 'admin-1', name: 'Ari Operator', role: 'ADMIN' }
const changePasswordUrl = '/api/v1/auth/change-password'
const updateProfileUrl = '/api/v1/auth/profile'

function button(wrapper, label) {
  const match = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(match, `Missing button: ${label}`).toBeDefined()
  return match
}

function deferredResponse() {
  let resolve
  const promise = new Promise((finish) => { resolve = finish })
  return { promise, resolve }
}

describe('AppNavbar', () => {
  let wrapper
  let pinia
  let auth
  let router

  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.clear()
    pinia = createPinia()
    auth = useAuthStore(pinia)
    const page = { template: '<div />' }
    router = createRouter({
      history: createMemoryHistory(),
      routes: ['/', '/workbench', '/dashboard', '/billing', '/wallet', '/login', '/register', '/admin/users', '/admin/transactions']
        .map((path) => ({ path, component: page })),
    })
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    auth.logout()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function openNavbar({ path = '/', user, balance = 12, fluid } = {}) {
    if (user) auth.setAuth({ ...user }, 'fixture-token', balance)
    await router.push(path)
    wrapper = mount(AppNavbar, {
      attachTo: document.body,
      props: { fluid },
      global: { plugins: [pinia, router] },
    })
    return wrapper
  }

  const toggle = () => wrapper.get('[aria-label="Navigasi Menu"]')
  const trigger = () => wrapper.get('[aria-haspopup="menu"]')
  const menu = () => wrapper.get('[role="menu"]')
  const findDialog = () => document.body.querySelector('[role="dialog"]')
  const dialog = () => {
    const element = findDialog()
    expect(element).not.toBeNull()
    return new DOMWrapper(element)
  }
  const nav = () => wrapper.get('nav[aria-label="Navigasi Utama"]')

  function drawer() {
    expect(toggle().attributes('aria-expanded')).toBe('true')
    const panels = wrapper.findAll('header > div')
    expect(panels).toHaveLength(2)
    return panels[1]
  }

  async function openSettings(label = 'Pengaturan Akun') {
    await trigger().trigger('click')
    await button(menu(), label).trigger('click')
  }

  async function fillPassword({ current = 'OldPassword1', password = 'NewPassword9', confirm = password } = {}) {
    const [currentInput, newInput, confirmInput] = dialog().findAll('input[type="password"]')
    await currentInput.setValue(current)
    await newInput.setValue(password)
    await confirmInput.setValue(confirm)
  }

  async function escape() {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
  }

  it.each([
    [false, 'max-w-[1200px]'],
    [null, 'max-w-[1800px]'],
  ])('renders the expected container width for fluid=%s', async (fluid, widthClass) => {
    await openNavbar({ fluid })
    expect(wrapper.get('header > div').classes()).toContain(widthClass)
  })

  it('shows public navigation and closes the mobile drawer when login or registration is selected', async () => {
    await openNavbar()
    expect(wrapper.get('a[aria-label="Polaris Audio"]').attributes('href')).toBe('/')
    expect(wrapper.find('[aria-haspopup="menu"]').exists()).toBe(false)
    expect(wrapper.get('header a[href="/login"]').text()).toBe('Masuk')
    expect(wrapper.get('header a[href="/register"]').text()).toBe('Daftar Akun')

    for (const [path, label] of [['/login', 'Masuk ke Studio'], ['/register', 'Daftar Akun Baru']]) {
      await toggle().trigger('click')
      const link = drawer().get(`a[href="${path}"]`)
      expect(link.text()).toBe(label)
      await link.trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(path)
      expect(toggle().attributes('aria-expanded')).toBe('false')
    }
  })

  it('highlights desktop and mobile workspace routes, including the wallet alias', async () => {
    await openNavbar({ user: engineer })
    const destinations = [
      ['/', '/'],
      ['/workbench', '/workbench'],
      ['/dashboard', '/dashboard'],
      ['/billing', '/billing'],
      ['/wallet', '/billing'],
    ]
    for (const [path, href] of destinations) {
      await router.push(path)
      await nextTick()
      const desktopLinks = nav().findAll('a')
      expect(desktopLinks.filter((link) => link.classes().includes('font-semibold')).map((link) => link.attributes('href')))
        .toEqual([href])
      await toggle().trigger('click')
      const mobileLinks = drawer().findAll('a').filter((link) => link.classes().includes('font-bold'))
      expect(mobileLinks.map((link) => link.attributes('href'))).toEqual([href])
      await toggle().trigger('click')
    }

    for (const path of ['/workbench', '/dashboard', '/billing', '/']) {
      await toggle().trigger('click')
      await drawer().get(`a[href="${path}"]`).trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(path)
      expect(toggle().attributes('aria-expanded')).toBe('false')
    }
  })

  it('offers admin routes on desktop and mobile and hides token quota for administrators', async () => {
    await openNavbar({ user: admin, path: '/admin/users' })
    expect(wrapper.get('a[aria-label="Polaris Audio"]').attributes('href')).toBe('/admin/users')
    expect(nav().findAll('a').map((link) => link.attributes('href'))).toEqual(['/admin/users', '/admin/transactions'])
    expect(nav().get('a[href="/admin/users"]').classes()).toContain('font-semibold')
    await trigger().trigger('click')
    expect(menu().text()).toContain('Admin Operator')
    expect(menu().find('a[href="/billing"]').exists()).toBe(false)
    await trigger().trigger('click')

    for (const [from, to] of [
      ['/admin/users', '/admin/transactions'],
      ['/admin/transactions', '/admin/users'],
    ]) {
      expect(nav().get(`a[href="${from}"]`).classes()).toContain('font-semibold')
      await toggle().trigger('click')
      expect(drawer().get(`a[href="${from}"]`).classes()).toContain('font-bold')
      expect(drawer().text()).toContain('Admin Operator')
      expect(drawer().find('a[href="/billing"]').exists()).toBe(false)
      await drawer().get(`a[href="${to}"]`).trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(to)
      expect(toggle().attributes('aria-expanded')).toBe('false')
    }
  })

  it('shows guest-specific quota and account actions on desktop and ends the guest session', async () => {
    await openNavbar({ user: guest, balance: 3 })
    expect(trigger().text()).toBe('Sesi Tamu')
    await trigger().trigger('click')
    expect(menu().text()).toContain('Akun Tamu Sementara')
    expect(menu().text()).toContain('Kuota Demo')
    expect(menu().text()).toContain('3 Token')
    expect(menu().text()).not.toContain('Pengaturan Akun')

    for (const path of ['/billing', '/login', '/register']) {
      await menu().get(`a[href="${path}"]`).trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(path)
      expect(trigger().attributes('aria-expanded')).toBe('false')
      await trigger().trigger('click')
    }
    await button(menu(), 'Akhiri Sesi Tamu').trigger('click')
    await flushPromises()
    expect(auth.isAuthenticated).toBe(false)
    expect(localStorage.getItem('polaris_token')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('opens guest quota and account links in the mobile drawer without exposing settings', async () => {
    await openNavbar({ user: guest, balance: 3 })
    for (const [path, label] of [
      ['/billing', 'Kuota Demo'],
      ['/login', 'Masuk ke Studio'],
      ['/register', 'Daftar Akun Permanen'],
    ]) {
      await toggle().trigger('click')
      const link = drawer().findAll(`a[href="${path}"]`).find((candidate) => candidate.text().includes(label))
      expect(link).toBeDefined()
      expect(drawer().text()).not.toContain('Pengaturan Akun')
      await link.trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(path)
      expect(toggle().attributes('aria-expanded')).toBe('false')
    }
  })

  it('closes menus on route changes and Escape, restoring focus to the account trigger', async () => {
    await openNavbar({ user: engineer })
    const account = trigger()
    await account.trigger('click')
    expect(account.attributes('aria-expanded')).toBe('true')
    expect(menu().text()).toContain('ari@example.test')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await nextTick()
    expect(account.attributes('aria-expanded')).toBe('true')
    await menu().trigger('click')
    expect(menu().exists()).toBe(true)

    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(account.attributes('aria-expanded')).toBe('false')
    await account.trigger('click')
    wrapper.get('a[aria-label="Polaris Audio"]').element.focus()
    await escape()
    expect(account.attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(account.element)

    await toggle().trigger('click')
    await escape()
    expect(toggle().attributes('aria-expanded')).toBe('false')
    await toggle().trigger('click')
    await account.trigger('click')
    await router.push('/dashboard?tab=audit')
    await nextTick()
    expect(account.attributes('aria-expanded')).toBe('false')
    expect(toggle().attributes('aria-expanded')).toBe('false')
    await escape()
    expect(account.attributes('aria-expanded')).toBe('false')
    expect(toggle().attributes('aria-expanded')).toBe('false')
  })

  it('removes the document and window listeners that were registered at mount', async () => {
    const addKeydown = vi.spyOn(window, 'addEventListener')
    const addClick = vi.spyOn(document, 'addEventListener')
    const removeKeydown = vi.spyOn(window, 'removeEventListener')
    const removeClick = vi.spyOn(document, 'removeEventListener')
    const view = await openNavbar()
    const keydown = addKeydown.mock.calls.find(([event]) => event === 'keydown')
    const click = addClick.mock.calls.find(([event]) => event === 'click')
    expect(keydown).toBeDefined()
    expect(click).toBeDefined()
    view.unmount()
    wrapper = undefined
    expect(removeKeydown).toHaveBeenCalledWith(...keydown)
    expect(removeClick).toHaveBeenCalledWith(...click)
  })

  it('opens profile settings from mobile, closes the drawer, and logs out from the mobile account menu', async () => {
    await openNavbar({ user: engineer })
    await toggle().trigger('click')
    expect(drawer().text()).toContain('Pro Engineer')
    expect(drawer().text()).toContain('12 Token')
    const quota = drawer().findAll('a[href="/billing"]').find((link) => link.text().includes('Kuota Token'))
    expect(quota).toBeDefined()
    await quota.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/billing')
    expect(toggle().attributes('aria-expanded')).toBe('false')

    await toggle().trigger('click')
    await button(drawer(), 'Pengaturan Akun').trigger('click')
    expect(toggle().attributes('aria-expanded')).toBe('false')
    expect(dialog().get('input[type="email"]').element.disabled).toBe(true)
    await dialog().get('[aria-label="Tutup dialog pengaturan"]').trigger('click')
    expect(findDialog()).toBeNull()

    await toggle().trigger('click')
    await button(drawer(), 'Keluar Akun').trigger('click')
    await flushPromises()
    expect(auth.isAuthenticated).toBe(false)
    expect(axios.defaults.headers.common.Authorization).toBeUndefined()
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('opens token quota from the personal account menu and clears the account on desktop logout', async () => {
    await openNavbar({ user: engineer, path: '/dashboard' })
    await trigger().trigger('click')
    expect(menu().text()).toContain('Kuota Token')
    await menu().get('a[href="/billing"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/billing')
    await trigger().trigger('click')
    await button(menu(), 'Keluar').trigger('click')
    await flushPromises()
    expect(auth.user).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('validates blank profile names and saves a trimmed name without changing the email', async () => {
    await openNavbar({ user: engineer })
    await openSettings()
    expect(dialog().get('input[type="email"]').element.value).toBe(engineer.email)
    expect(dialog().get('input[type="email"]').element.disabled).toBe(true)
    const name = dialog().get('input[placeholder="Masukkan nama lengkap"]')
    expect(name.element.value).toBe(engineer.name)

    for (const invalid of ['', '  ']) {
      await name.setValue(invalid)
      await dialog().get('form').trigger('submit')
      expect(dialog().text()).toContain('Nama lengkap wajib diisi')
      expect(axios.patch).not.toHaveBeenCalled()
    }
    const pending = deferredResponse()
    axios.patch.mockReturnValueOnce(pending.promise)
    await name.setValue('  Ari Studio  ')
    await dialog().get('form').trigger('submit')
    expect(button(dialog(), 'Menyimpan...').element.disabled).toBe(true)
    expect(axios.patch).toHaveBeenCalledExactlyOnceWith(updateProfileUrl, { name: 'Ari Studio' })

    pending.resolve({ data: { user: { name: 'Ari Studio' } } })
    await flushPromises()
    expect(dialog().text()).toContain('Profil berhasil diperbarui')
    expect(button(dialog(), 'Simpan Profil').element.disabled).toBe(false)
    expect(trigger().text()).toBe('Ari Studio')
    expect(JSON.parse(localStorage.getItem('polaris_user'))).toEqual({ ...engineer, name: 'Ari Studio' })

    await dialog().trigger('click')
    expect(dialog().exists()).toBe(true)
    dialog().element.parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(findDialog()).toBeNull()
    await openSettings()
    expect(dialog().text()).not.toContain('Profil berhasil diperbarui')
  })

  it.each([
    [{ response: { data: { error: 'Nama sudah digunakan' } } }, 'Nama sudah digunakan'],
    [new Error('Network unavailable'), 'Gagal memperbarui profil'],
  ])('shows profile errors and keeps the original stored name', async (error, message) => {
    await openNavbar({ user: engineer })
    await openSettings()
    const name = dialog().get('input[placeholder="Masukkan nama lengkap"]')
    await name.setValue('Ari Studio')
    axios.patch.mockRejectedValueOnce(error)
    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(dialog().text()).toContain(message)
    expect(name.element.value).toBe('Ari Studio')
    expect(JSON.parse(localStorage.getItem('polaris_user')).name).toBe(engineer.name)
    expect(button(dialog(), 'Simpan Profil').element.disabled).toBe(false)
    await escape()
    expect(findDialog()).toBeNull()
  })

  it('does not restore the profile when the session is cleared during a pending profile request', async () => {
    await openNavbar({ user: { ...engineer, name: undefined } })
    const pending = deferredResponse()
    axios.patch.mockReturnValueOnce(pending.promise)
    await openSettings()
    const name = dialog().get('input[placeholder="Masukkan nama lengkap"]')
    expect(name.element.value).toBe('')
    await name.setValue('New name')
    await dialog().get('form').trigger('submit')
    expect(axios.patch).toHaveBeenCalledOnce()

    auth.logout()
    pending.resolve({ data: { user: { name: 'New name' }, message: 'Perubahan disimpan' } })
    await flushPromises()
    expect(dialog().text()).toContain('Perubahan disimpan')
    expect(auth.user).toBeNull()
    expect(localStorage.getItem('polaris_user')).toBeNull()
  })

  it('shows password recovery guidance for an OAuth-only account', async () => {
    await openNavbar({ user: { ...engineer, hasPassword: false } })
    await openSettings('Ubah Kata Sandi')
    expect(dialog().get('[role="status"]').text()).toContain('Lupa Kata Sandi')
    expect(dialog().find('input[type="password"]').exists()).toBe(false)
    await button(dialog(), 'Profil Akun').trigger('click')
    expect(dialog().get('input[type="email"]').element.value).toBe(engineer.email)
    await button(dialog(), 'Ubah Kata Sandi').trigger('click')
    await button(dialog(), 'Tutup').trigger('click')
    expect(findDialog()).toBeNull()
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('rejects each missing password field, a mismatch, and weak passwords before calling the API', async () => {
    await openNavbar({ user: engineer })
    await openSettings('Ubah Kata Sandi')
    for (const input of [{ current: '' }, { password: '' }, { confirm: '' }]) {
      await fillPassword(input)
      await dialog().get('form').trigger('submit')
      expect(dialog().text()).toContain('Seluruh kolom kata sandi wajib diisi')
    }
    await fillPassword({ confirm: 'DoesNotMatch1' })
    await dialog().get('form').trigger('submit')
    expect(dialog().text()).toContain('Konfirmasi kata sandi baru tidak cocok')
    for (const password of ['Abc12', 'lettersOnly', '123456789']) {
      await fillPassword({ password })
      await dialog().get('form').trigger('submit')
      expect(dialog().text()).toContain('kombinasi huruf serta angka')
    }
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('shows password errors, permits retry, and redirects to login after successful rotation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await openNavbar({ user: engineer, path: '/dashboard' })
    await openSettings('Ubah Kata Sandi')
    await fillPassword()
    axios.post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'Kata sandi saat ini salah' } } })
    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(dialog().text()).toContain('Kata sandi saat ini salah')
    expect(auth.isAuthenticated).toBe(true)

    axios.post.mockRejectedValueOnce(new Error('Network unavailable'))
    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(dialog().text()).toContain('Gagal memperbarui kata sandi')

    const pending = deferredResponse()
    axios.post.mockReturnValueOnce(pending.promise)
    await dialog().get('form').trigger('submit')
    expect(button(dialog(), 'Menyimpan...').element.disabled).toBe(true)
    expect(axios.post).toHaveBeenLastCalledWith(changePasswordUrl, {
      currentPassword: 'OldPassword1',
      newPassword: 'NewPassword9',
      confirmPassword: 'NewPassword9',
    })
    pending.resolve({ data: {} })
    await flushPromises()
    expect(dialog().text()).toContain('Kata sandi berhasil diperbarui. Mengalihkan ke login...')
    expect(dialog().findAll('input[type="password"]').map((input) => input.element.value)).toEqual(['', '', ''])
    await vi.advanceTimersByTimeAsync(1499)
    expect(auth.isAuthenticated).toBe(true)
    expect(router.currentRoute.value.path).toBe('/dashboard')
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(auth.isAuthenticated).toBe(false)
    expect(localStorage.getItem('polaris_token')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('clears password values and server feedback when the settings dialog is reopened', async () => {
    await openNavbar({ user: { ...engineer, hasPassword: undefined } })
    await openSettings('Ubah Kata Sandi')
    await fillPassword()
    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Perubahan ditolak' } } })
    await dialog().get('form').trigger('submit')
    await flushPromises()
    expect(dialog().text()).toContain('Perubahan ditolak')
    await button(dialog(), 'Tutup').trigger('click')

    await openSettings('Ubah Kata Sandi')
    expect(dialog().text()).not.toContain('Perubahan ditolak')
    expect(dialog().findAll('input[type="password"]').map((input) => input.element.value)).toEqual(['', '', ''])
  })
})
