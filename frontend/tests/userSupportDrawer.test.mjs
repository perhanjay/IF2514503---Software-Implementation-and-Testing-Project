import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import axios from 'axios'
import UserSupportDrawer from '../src/components/admin/UserSupportDrawer.vue'
import { useAuthStore } from '../src/stores/auth.js'

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    patch: vi.fn(),
    post: vi.fn(),
    defaults: { headers: { common: {} } },
  },
}))

const user = {
  id: 'user-42',
  name: 'Ayu Pratama',
  email: 'ayu@example.test',
  status: 'ACTIVE',
  statusReason: null,
  wallet: { balance: 10 },
  transactions: [],
}
const userPath = `/api/v1/admin/users/${user.id}`
const drawerSelector = '[role="dialog"][aria-labelledby="drawer-headline"]'
const suspendSelector = '[role="dialog"][aria-labelledby="suspend-user-modal-title"]'
const revokeSelector = '[role="dialog"][aria-labelledby="revoke-sessions-modal-title"]'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function userResponse(data = user) {
  return { data: { user: structuredClone(data) } }
}

function apiError(error) {
  return { response: { data: { error } } }
}

function dialog(selector = drawerSelector) {
  return new DOMWrapper(document.querySelector(selector))
}

function button(label, container = dialog()) {
  return container.findAll('button').find((item) => item.text().trim() === label)
}

async function pressKey(key = 'Escape') {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  await nextTick()
}

describe('UserSupportDrawer', () => {
  let wrapper
  let auth
  let host

  beforeEach(() => {
    vi.resetAllMocks()
    const pinia = createPinia()
    auth = useAuthStore(pinia)
    auth.user = { id: 'admin-1', name: 'Admin' }
    host = document.createElement('div')
    document.body.append(host)
    wrapper = mount(UserSupportDrawer, {
      attachTo: host,
      global: { plugins: [pinia] },
    })
  })

  afterEach(() => {
    wrapper?.unmount()
    host.remove()
    vi.restoreAllMocks()
  })

  async function openDrawer(data = user) {
    axios.get.mockResolvedValueOnce(userResponse(data))
    await wrapper.setProps({ userId: data.id, isOpen: true })
    await flushPromises()
  }

  it('loads on opening, offers retry after a failed request, and shows the details from a successful retry', async () => {
    const request = deferred()
    axios.get.mockReturnValueOnce(request.promise)

    await wrapper.setProps({ userId: user.id })
    expect(document.querySelector(drawerSelector)).toBeNull()
    expect(axios.get).not.toHaveBeenCalled()

    await wrapper.setProps({ isOpen: true })
    expect(dialog().attributes('aria-modal')).toBe('true')
    expect(dialog().get('[aria-busy="true"]').attributes('aria-label')).toBe('Memuat rincian pengguna')
    expect(axios.get).toHaveBeenCalledExactlyOnceWith(userPath)
    request.reject(apiError('Akun sementara tidak tersedia'))
    await flushPromises()

    expect(dialog().find('[aria-busy="true"]').exists()).toBe(false)
    expect(dialog().get('[role="alert"] p').text()).toBe('Akun sementara tidak tersedia')
    axios.get.mockResolvedValueOnce(userResponse({
      ...user,
      transactions: [{
        id: 'transaction-1',
        type: 'TOPUP',
        amount: 10,
        description: 'Pembelian saldo',
        createdAt: '2026-11-27T08:00:00.000Z',
      }],
    }))

    await button('Coba Lagi').trigger('click')
    await flushPromises()
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(axios.get).toHaveBeenLastCalledWith(userPath)
    expect(dialog().find('[role="alert"]').exists()).toBe(false)
    expect(dialog().text()).toContain('Kelola Pengguna')
    expect(dialog().text()).toContain('Ayu Pratama')
    expect(dialog().text()).toContain('ayu@example.test')
    expect(dialog().get('[aria-labelledby="token-adjustment-heading"]').text()).toContain('10 Token')
    expect(dialog().get('[aria-labelledby="user-ledger-heading"]').text()).toContain('Pembelian saldo')
    expect(button('Tangguhkan Akun').element.disabled).toBe(false)
  })

  it.each([
    ['the header close button', () => dialog().get('[aria-label="Tutup panel"]').trigger('click')],
    ['the footer close button', () => button('Tutup').trigger('click')],
    ['the backdrop', () => dialog().get('div[aria-hidden="true"]').trigger('click')],
    ['Escape', () => pressKey()],
  ])('requests closing through %s and restores focus once closed', async (_label, close) => {
    const opener = document.createElement('button')
    host.append(opener)
    opener.focus()
    await openDrawer()
    expect(dialog().element.contains(document.activeElement)).toBe(true)

    await pressKey('Enter')
    expect(wrapper.emitted('close')).toBeUndefined()
    await close()
    expect(wrapper.emitted('close')).toEqual([[]])

    await wrapper.setProps({ isOpen: false })
    await nextTick()
    expect(document.querySelector(drawerSelector)).toBeNull()
    expect(document.activeElement).toBe(opener)
    await pressKey()
    expect(wrapper.emitted('close')).toEqual([[]])
  })

  it('clears detail and confirmation state on target changes and when reopening', async () => {
    await openDrawer()
    await button('Tangguhkan Akun').trigger('click')
    await dialog(suspendSelector).get('textarea').setValue('Alasan untuk Ayu')
    expect(dialog(suspendSelector).text()).toContain('Tangguhkan akun Ayu Pratama?')

    const nextUser = { id: 'user-84', name: 'Bagus', status: 'ACTIVE' }
    const request = deferred()
    axios.get.mockReturnValueOnce(request.promise)
    await wrapper.setProps({ userId: nextUser.id })
    expect(document.querySelector(suspendSelector)).toBeNull()
    expect(dialog().text()).not.toContain('Ayu Pratama')
    expect(dialog().find('[aria-busy="true"]').exists()).toBe(true)
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users/user-84')

    await wrapper.setProps({ userId: null })
    request.resolve(userResponse(nextUser))
    await flushPromises()
    expect(dialog().text()).not.toContain('Bagus')
    expect(dialog().find('[aria-busy="true"]').exists()).toBe(false)
    expect(axios.get).toHaveBeenCalledTimes(2)

    await wrapper.setProps({ isOpen: false, userId: nextUser.id })
    expect(document.querySelector(drawerSelector)).toBeNull()
    expect(axios.get).toHaveBeenCalledTimes(2)
    await openDrawer(nextUser)
    expect(dialog().text()).toContain('Bagus')
    expect(dialog().get('[aria-labelledby="token-adjustment-heading"]').text()).toContain('0 Token')
    expect(dialog().get('[aria-labelledby="user-ledger-heading"]').text()).toContain('0 Mutasi')
    await button('Tangguhkan Akun').trigger('click')
    expect(dialog(suspendSelector).get('textarea').element.value).toBe('')
  })

  it('blocks suspension of the signed-in account even if its confirmation was already open', async () => {
    await openDrawer()
    const suspend = button('Tangguhkan Akun')

    auth.user = { id: user.id }
    await suspend.trigger('click')
    expect(document.querySelector(suspendSelector)).toBeNull()
    expect(button('Tangguhkan Akun').element.disabled).toBe(true)
    expect(dialog().text()).toContain('Akun Anda sendiri tidak dapat ditangguhkan.')

    auth.user = { id: 'admin-1' }
    await nextTick()
    await button('Tangguhkan Akun').trigger('click')
    expect(document.querySelector(suspendSelector)).not.toBeNull()
    auth.user = { id: user.id }
    await button('Ya, Tangguhkan', dialog(suspendSelector)).trigger('click')
    await flushPromises()

    expect(axios.patch).not.toHaveBeenCalled()
    expect(wrapper.emitted('user-updated')).toBeUndefined()
  })

  it('keeps a failed suspension in its confirmation, clears it on Escape, then suspends and reactivates the account', async () => {
    await openDrawer()
    await button('Tangguhkan Akun').trigger('click')
    const request = deferred()
    axios.patch.mockReturnValueOnce(request.promise)
    await dialog(suspendSelector).get('textarea').setValue('Alasan pertama')
    await button('Ya, Tangguhkan', dialog(suspendSelector)).trigger('click')

    expect(axios.patch).toHaveBeenCalledWith(`${userPath}/status`, {
      status: 'SUSPENDED', reason: 'Alasan pertama',
    })
    expect(dialog(suspendSelector).get('textarea').element.disabled).toBe(true)
    expect(button('Memproses...', dialog(suspendSelector)).element.disabled).toBe(true)
    expect(dialog().get('[aria-label="Tutup panel"]').element.disabled).toBe(true)
    await pressKey()
    expect(document.querySelector(suspendSelector)).not.toBeNull()
    expect(wrapper.emitted('close')).toBeUndefined()

    request.reject(apiError('Penangguhan gagal'))
    await flushPromises()
    expect(dialog(suspendSelector).get('[role="alert"]').text()).toBe('Penangguhan gagal')
    expect(wrapper.emitted('user-updated')).toBeUndefined()
    await pressKey()
    expect(document.querySelector(suspendSelector)).toBeNull()
    expect(wrapper.emitted('close')).toBeUndefined()

    await button('Tangguhkan Akun').trigger('click')
    expect(dialog(suspendSelector).get('textarea').element.value).toBe('')
    expect(dialog(suspendSelector).find('[role="alert"]').exists()).toBe(false)
    await dialog(suspendSelector).get('textarea').setValue('  Tinjauan akun  ')
    axios.patch.mockResolvedValueOnce(userResponse({ status: 'SUSPENDED', statusReason: 'Tinjauan akun' }))
    await button('Ya, Tangguhkan', dialog(suspendSelector)).trigger('click')
    await flushPromises()

    expect(axios.patch).toHaveBeenLastCalledWith(`${userPath}/status`, {
      status: 'SUSPENDED', reason: 'Tinjauan akun',
    })
    expect(document.querySelector(suspendSelector)).toBeNull()
    expect(dialog().text()).toContain('Tinjauan akun')
    expect(dialog().get('[role="status"]').text()).toBe('Akun pengguna berhasil ditangguhkan')
    expect(wrapper.emitted('user-updated')).toEqual([[]])
    await dialog().get('[aria-label="Tutup pesan sukses"]').trigger('click')
    expect(dialog().find('[role="status"]').exists()).toBe(false)

    axios.patch.mockRejectedValueOnce(apiError('Aktivasi ditolak'))
    await button('Aktifkan Kembali').trigger('click')
    await flushPromises()
    expect(dialog().get('[role="alert"]').text()).toBe('Aktivasi ditolak')
    expect(dialog().text()).toContain('Tinjauan akun')
    await dialog().get('[aria-label="Tutup pesan galat"]').trigger('click')
    expect(dialog().find('[role="alert"]').exists()).toBe(false)

    axios.patch.mockResolvedValueOnce(userResponse({ status: 'ACTIVE' }))
    await button('Aktifkan Kembali').trigger('click')
    await flushPromises()
    expect(axios.patch).toHaveBeenLastCalledWith(`${userPath}/status`, { status: 'ACTIVE' })
    expect(dialog().text()).not.toContain('Tinjauan akun')
    expect(button('Tangguhkan Akun').element.disabled).toBe(false)
    expect(dialog().get('[role="status"]').text()).toBe('Akun pengguna berhasil diaktifkan kembali')
    expect(wrapper.emitted('user-updated')).toEqual([[], []])
  })

  it('keeps revocation errors inside the confirmation, supports cancellation, and closes it after a successful retry', async () => {
    auth.user = null
    await openDrawer()
    await button('Cabut Semua Sesi').trigger('click')
    expect(dialog(revokeSelector).text()).toContain('Cabut semua sesi Ayu Pratama?')
    await button('Batal', dialog(revokeSelector)).trigger('click')
    expect(document.querySelector(revokeSelector)).toBeNull()
    expect(axios.post).not.toHaveBeenCalled()

    const request = deferred()
    axios.post.mockReturnValueOnce(request.promise)
    await button('Cabut Semua Sesi').trigger('click')
    await button('Cabut Semua Sesi', dialog(revokeSelector)).trigger('click')
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${userPath}/revoke-sessions`)
    expect(button('Mencabut...', dialog(revokeSelector)).element.disabled).toBe(true)
    await pressKey()
    expect(document.querySelector(revokeSelector)).not.toBeNull()
    expect(wrapper.emitted('close')).toBeUndefined()

    request.reject(apiError('Pencabutan ditolak'))
    await flushPromises()
    expect(dialog(revokeSelector).get('[role="alert"]').text()).toBe('Pencabutan ditolak')
    expect(wrapper.emitted('user-updated')).toBeUndefined()
    await pressKey()
    expect(document.querySelector(revokeSelector)).toBeNull()
    expect(wrapper.emitted('close')).toBeUndefined()

    await button('Cabut Semua Sesi').trigger('click')
    expect(dialog(revokeSelector).find('[role="alert"]').exists()).toBe(false)
    axios.post.mockResolvedValueOnce({ data: { message: 'Sesi dicabut' } })
    await button('Cabut Semua Sesi', dialog(revokeSelector)).trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith(`${userPath}/revoke-sessions`)
    expect(document.querySelector(revokeSelector)).toBeNull()
    expect(dialog().get('[role="status"]').text()).toBe('Sesi dicabut')
    expect(wrapper.emitted('user-updated')).toEqual([[]])
  })

  it('validates token deductions, prevents dismissal and security confirmations while saving, and refreshes the ledger', async () => {
    await openDrawer()
    const amount = dialog().get('#admin-token-amount')
    const description = dialog().get('#admin-token-desc')
    const submit = button('Terapkan Penyesuaian Token')
    const tokenForm = dialog().get('form')
    expect(submit.element.disabled).toBe(true)
    await tokenForm.trigger('submit')
    expect(axios.post).not.toHaveBeenCalled()

    await button('Potong (-)').trigger('click')
    await description.setValue('  Koreksi saldo  ')
    await amount.setValue('11')
    expect(dialog().text()).toContain('Saldo saat ini tidak mencukupi untuk pemotongan sebesar 11 Token.')
    expect(submit.element.disabled).toBe(true)
    await tokenForm.trigger('submit')
    expect(axios.post).not.toHaveBeenCalled()

    await amount.setValue('3')
    expect(dialog().text()).toContain('7 Token')
    expect(submit.element.disabled).toBe(false)
    const mutation = deferred()
    const refresh = deferred()
    axios.post.mockReturnValueOnce(mutation.promise)
    axios.get.mockReturnValueOnce(refresh.promise)
    await tokenForm.trigger('submit')

    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${userPath}/tokens`, {
      amount: 3, type: 'DEDUCTION', description: 'Koreksi saldo',
    })
    expect(amount.element.disabled).toBe(true)
    expect(dialog().get('[aria-label="Tutup panel"]').element.disabled).toBe(true)
    expect(button('Tutup').element.disabled).toBe(true)
    await dialog().get('div[aria-hidden="true"]').trigger('click')
    await pressKey()
    await button('Tangguhkan Akun').trigger('click')
    await button('Cabut Semua Sesi').trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(document.querySelector(suspendSelector)).toBeNull()
    expect(document.querySelector(revokeSelector)).toBeNull()

    mutation.resolve({ data: {} })
    await flushPromises()
    expect(amount.element.value).toBe('1')
    expect(description.element.value).toBe('')
    expect(amount.element.disabled).toBe(true)
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(axios.get).toHaveBeenLastCalledWith(userPath)
    expect(wrapper.emitted('user-updated')).toBeUndefined()
    refresh.resolve(userResponse({
      ...user,
      wallet: { balance: 7 },
      transactions: [{ id: 'tx-51', type: 'DEDUCTION', amount: -3, description: 'Koreksi saldo' }],
    }))
    await flushPromises()

    expect(amount.element.disabled).toBe(false)
    expect(dialog().get('[aria-labelledby="token-adjustment-heading"]').text()).toContain('7 Token')
    expect(dialog().get('[aria-labelledby="user-ledger-heading"]').text()).toContain('Koreksi saldo')
    expect(dialog().get('[role="status"]').text()).toBe('Penyesuaian token berhasil diproses')
    expect(wrapper.emitted('user-updated')).toEqual([[]])
  })

  it('removes the global Escape listener when unmounted with the drawer open', async () => {
    const addListener = vi.spyOn(window, 'addEventListener')
    const removeListener = vi.spyOn(window, 'removeEventListener')
    await openDrawer()
    const listeners = addListener.mock.calls.filter(([event]) => event === 'keydown')
    expect(listeners).toHaveLength(1)
    const [, listener] = listeners[0]

    wrapper.unmount()
    wrapper = null

    expect(removeListener).toHaveBeenCalledWith('keydown', listener)
    expect(document.querySelector(drawerSelector)).toBeNull()
  })
})
