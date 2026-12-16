import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import axios from 'axios'
import { useUserSupportActions } from '../src/composables/useUserSupportActions.js'

vi.mock('axios', () => ({
  default: { get: vi.fn(), patch: vi.fn(), post: vi.fn() },
}))

const userId = 'user-42'
const userPath = `/api/v1/admin/users/${userId}`
const activeUser = { id: userId, name: 'Ayu Pratama', status: 'ACTIVE', statusReason: null }
const adjustment = { amount: 3, type: 'REFUND', description: 'Kompensasi downtime' }

function setup(options) {
  const props = reactive({ userId, isOpen: true })
  const emit = vi.fn()
  const actions = useUserSupportActions(props, emit, options)
  return { actions, props, emit }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function userResponse(user) {
  return { data: { user } }
}

function apiError(error) {
  return { response: { data: { error } } }
}

describe('useUserSupportActions', () => {
  beforeEach(() => vi.resetAllMocks())

  it('fetches the selected user, clears previous feedback, and tracks loading', async () => {
    const { actions } = setup()
    const response = deferred()
    axios.get.mockReturnValueOnce(response.promise)
    actions.fetchError.value = 'Galat sebelumnya'
    actions.notice.value = { isError: true, text: 'Pesan sebelumnya' }

    const fetch = actions.fetchUserDetail()

    expect(axios.get).toHaveBeenCalledWith(userPath)
    expect(actions.loading.value).toBe(true)
    expect(actions.fetchError.value).toBe('')
    expect(actions.notice.value).toBeNull()
    response.resolve(userResponse(activeUser))
    await fetch

    expect(actions.userData.value).toEqual(activeUser)
    expect(actions.loading.value).toBe(false)
  })

  it.each([
    ['the server message', apiError('Pengguna tidak ditemukan'), 'Pengguna tidak ditemukan'],
    ['the fallback message', new Error('Network unavailable'), 'Gagal memuat rincian pengguna'],
  ])('reports a failed fetch with %s and preserves existing data and feedback when requested', async (_label, error, expected) => {
    const { actions } = setup()
    const notice = { isError: false, text: 'Perubahan sebelumnya tersimpan' }
    actions.userData.value = { ...activeUser }
    actions.notice.value = notice
    axios.get.mockRejectedValueOnce(error)

    await actions.fetchUserDetail({ clearNotice: false })

    expect(actions.fetchError.value).toBe(expected)
    expect(actions.userData.value).toEqual(activeUser)
    expect(actions.notice.value).toEqual(notice)
    expect(actions.loading.value).toBe(false)
  })

  it('ignores an older successful fetch without clearing the newer request’s loading state', async () => {
    const { actions, props } = setup()
    const old = deferred()
    const current = deferred()
    const nextUser = { id: 'user-84', name: 'Bagus' }
    axios.get.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const oldFetch = actions.fetchUserDetail()
    props.userId = nextUser.id
    const currentFetch = actions.fetchUserDetail()

    old.resolve(userResponse(activeUser))
    await oldFetch
    expect(actions.userData.value).toBeNull()
    expect(actions.loading.value).toBe(true)

    current.resolve(userResponse(nextUser))
    await currentFetch
    expect(axios.get).toHaveBeenNthCalledWith(2, '/api/v1/admin/users/user-84')
    expect(actions.userData.value).toEqual(nextUser)
    expect(actions.loading.value).toBe(false)
  })

  it.each([
    ['success', (request) => request.resolve(userResponse(activeUser))],
    ['failure', (request) => request.reject(apiError('Galat permintaan lama'))],
  ])('ignores a fetch %s after the drawer closes or switches users', async (_label, settle) => {
    for (const newTarget of [{ isOpen: false }, { userId: 'another-user' }]) {
      const { actions, props } = setup()
      const response = deferred()
      axios.get.mockReturnValueOnce(response.promise)
      const fetch = actions.fetchUserDetail()

      Object.assign(props, newTarget)
      settle(response)
      await fetch

      expect(actions.userData.value).toBeNull()
      expect(actions.fetchError.value).toBe('')
      expect(actions.loading.value).toBe(false)
    }
  })

  it('can invalidate a pending fetch while keeping feedback, then clear all drawer state', async () => {
    const { actions } = setup()
    const response = deferred()
    const notice = { isError: false, text: 'Pesan sebelumnya' }
    actions.userData.value = { ...activeUser }
    actions.notice.value = notice
    actions.modalError.value = 'Galat modal sebelumnya'
    axios.get.mockReturnValueOnce(response.promise)
    const fetch = actions.fetchUserDetail({ clearNotice: false })

    actions.invalidateRequests()
    response.reject(apiError('Galat permintaan lama'))
    await fetch

    expect(actions.userData.value).toEqual(activeUser)
    expect(actions.notice.value).toEqual(notice)
    expect(actions.modalError.value).toBe('Galat modal sebelumnya')
    expect(actions.fetchError.value).toBe('')
    expect(actions.loading.value).toBe(false)

    actions.fetchError.value = 'Galat rincian sebelumnya'
    actions.invalidateRequests({ clearData: true })
    expect(actions.userData.value).toBeNull()
    expect(actions.notice.value).toBeNull()
    expect(actions.modalError.value).toBe('')
    expect(actions.fetchError.value).toBe('')
  })

  it('skips requests and update events when there is no selected user', async () => {
    const { actions, props, emit } = setup()
    props.userId = null

    await actions.fetchUserDetail()
    await actions.confirmSuspend('')
    await actions.reactivateAccount()
    await actions.adjustTokens(adjustment)
    await actions.confirmRevokeSessions()

    expect(axios.get).not.toHaveBeenCalled()
    expect(axios.patch).not.toHaveBeenCalled()
    expect(axios.post).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(actions.loading.value).toBe(false)
    expect(actions.statusLoading.value).toBe(false)
    expect(actions.tokenLoading.value).toBe(false)
    expect(actions.revokeLoading.value).toBe(false)
  })

  it('trims a suspension reason, updates the account in place, and calls the success hook', async () => {
    const onSuspendSuccess = vi.fn()
    const { actions, emit } = setup({ onSuspendSuccess })
    const response = deferred()
    axios.patch.mockReturnValueOnce(response.promise)
    actions.userData.value = { ...activeUser }
    const selectedUser = actions.userData.value
    actions.modalError.value = 'Galat sebelumnya'

    const suspend = actions.confirmSuspend('  Pelanggaran aturan  ')
    expect(axios.patch).toHaveBeenCalledWith(`${userPath}/status`, {
      status: 'SUSPENDED', reason: 'Pelanggaran aturan',
    })
    expect(actions.statusLoading.value).toBe(true)
    expect(actions.modalError.value).toBe('')
    expect(emit).not.toHaveBeenCalled()
    response.resolve({
      data: {
        user: { status: 'SUSPENDED', statusReason: 'Pelanggaran aturan' },
        message: 'Penangguhan tersimpan',
      },
    })
    await suspend

    expect(actions.userData.value).toBe(selectedUser)
    expect(actions.userData.value).toEqual({
      ...activeUser, status: 'SUSPENDED', statusReason: 'Pelanggaran aturan',
    })
    expect(actions.notice.value).toEqual({ isError: false, text: 'Penangguhan tersimpan' })
    expect(onSuspendSuccess).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
    expect(actions.statusLoading.value).toBe(false)
  })

  it('omits a blank suspension reason and supports missing initial data and success hooks', async () => {
    const { actions, emit } = setup()
    axios.patch.mockResolvedValueOnce(userResponse({ status: 'SUSPENDED' }))

    await actions.confirmSuspend('   ')

    expect(axios.patch).toHaveBeenCalledWith(`${userPath}/status`, {
      status: 'SUSPENDED', reason: undefined,
    })
    expect(actions.userData.value).toBeNull()
    expect(actions.notice.value).toEqual({ isError: false, text: 'Akun pengguna berhasil ditangguhkan' })
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
  })

  it('reactivates a suspended account and clears its previous suspension reason', async () => {
    const onSuspendSuccess = vi.fn()
    const { actions, emit } = setup({ onSuspendSuccess })
    actions.userData.value = { ...activeUser, status: 'SUSPENDED', statusReason: 'Alasan lama' }
    axios.patch.mockResolvedValueOnce(userResponse({ status: 'ACTIVE' }))

    await actions.reactivateAccount()

    expect(axios.patch).toHaveBeenCalledWith(`${userPath}/status`, { status: 'ACTIVE' })
    expect(actions.userData.value).toEqual(activeUser)
    expect(actions.notice.value).toEqual({ isError: false, text: 'Akun pengguna berhasil diaktifkan kembali' })
    expect(onSuspendSuccess).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
  })

  it('keeps token adjustment busy during the refresh and publishes the updated balance and ledger', async () => {
    const { actions, emit } = setup()
    const refresh = deferred()
    const resetForm = vi.fn()
    const updatedUser = {
      ...activeUser,
      wallet: { balance: 13 },
      transactions: [{ id: 'tx-81', ...adjustment }],
    }
    actions.adjustmentFormRef.value = { resetForm }
    actions.userData.value = { ...activeUser, wallet: { balance: 10 }, transactions: [] }
    actions.notice.value = { isError: true, text: 'Galat sebelumnya' }
    axios.post.mockResolvedValueOnce({ data: { message: 'Token dikembalikan' } })
    axios.get.mockReturnValueOnce(refresh.promise)

    const adjust = actions.adjustTokens(adjustment)
    expect(axios.post).toHaveBeenCalledWith(`${userPath}/tokens`, adjustment)
    expect(actions.tokenLoading.value).toBe(true)
    expect(actions.notice.value).toBeNull()
    await Promise.resolve()
    expect(resetForm).toHaveBeenCalledOnce()
    expect(axios.get).toHaveBeenCalledExactlyOnceWith(userPath)
    expect(actions.loading.value).toBe(true)
    expect(emit).not.toHaveBeenCalled()

    refresh.resolve(userResponse(updatedUser))
    await adjust
    expect(actions.userData.value).toEqual(updatedUser)
    expect(actions.notice.value).toEqual({ isError: false, text: 'Token dikembalikan' })
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
    expect(actions.loading.value).toBe(false)
    expect(actions.tokenLoading.value).toBe(false)
  })

  it('reports a saved token adjustment separately from a failed detail refresh', async () => {
    const { actions, emit } = setup()
    actions.userData.value = { ...activeUser }
    axios.post.mockResolvedValueOnce({ data: {} })
    axios.get.mockRejectedValueOnce(apiError('Pembaruan rincian gagal'))

    await actions.adjustTokens(adjustment)

    expect(actions.userData.value).toEqual(activeUser)
    expect(actions.fetchError.value).toBe('Pembaruan rincian gagal')
    expect(actions.notice.value).toEqual({ isError: false, text: 'Penyesuaian token berhasil diproses' })
    expect(actions.tokenLoading.value).toBe(false)
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
  })

  it.each([
    ['the API message', 'Sesi telah dicabut', 'Sesi telah dicabut', vi.fn()],
    ['the fallback message', undefined, 'Semua sesi pengguna telah berhasil dicabut', undefined],
  ])('revokes sessions and reports %s', async (_label, message, expected, onRevokeSuccess) => {
    const { actions, emit } = setup({ onRevokeSuccess })
    const response = deferred()
    axios.post.mockReturnValueOnce(response.promise)
    actions.modalError.value = 'Galat sebelumnya'

    const revoke = actions.confirmRevokeSessions()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${userPath}/revoke-sessions`)
    expect(actions.revokeLoading.value).toBe(true)
    expect(actions.modalError.value).toBe('')
    response.resolve({ data: { message } })
    await revoke

    if (onRevokeSuccess) expect(onRevokeSuccess).toHaveBeenCalledOnce()
    expect(actions.notice.value).toEqual({ isError: false, text: expected })
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
    expect(actions.revokeLoading.value).toBe(false)
  })

  describe.each([
    {
      name: 'suspension',
      invoke: (actions) => actions.confirmSuspend('Alasan penangguhan'),
      method: 'patch',
      flag: 'statusLoading',
      feedback: 'modalError',
      fallback: 'Gagal menangguhkan akun pengguna',
    },
    {
      name: 'reactivation',
      invoke: (actions) => actions.reactivateAccount(),
      method: 'patch',
      flag: 'statusLoading',
      feedback: 'notice',
      fallback: 'Gagal mengaktifkan kembali akun pengguna',
    },
    {
      name: 'token adjustment',
      invoke: (actions) => actions.adjustTokens(adjustment),
      method: 'post',
      flag: 'tokenLoading',
      feedback: 'notice',
      fallback: 'Gagal memproses penyesuaian token',
    },
    {
      name: 'session revocation',
      invoke: (actions) => actions.confirmRevokeSessions(),
      method: 'post',
      flag: 'revokeLoading',
      feedback: 'modalError',
      fallback: 'Gagal mencabut sesi aktif pengguna',
    },
  ])('$name request failure', ({ invoke, method, flag, feedback, fallback }) => {
    it.each([
      ['server', apiError('Permintaan ditolak'), 'Permintaan ditolak'],
      ['network', new Error('Network unavailable'), null],
    ])('publishes the %s error in the expected feedback channel', async (_label, error, message) => {
      const onSuspendSuccess = vi.fn()
      const onRevokeSuccess = vi.fn()
      const { actions, emit } = setup({ onSuspendSuccess, onRevokeSuccess })
      const resetForm = vi.fn()
      actions.adjustmentFormRef.value = { resetForm }
      actions.userData.value = { ...activeUser }
      axios[method].mockRejectedValueOnce(error)

      await invoke(actions)

      const text = message ?? fallback
      const expected = feedback === 'notice' ? { isError: true, text } : text
      expect(actions[feedback].value).toEqual(expected)
      if (feedback === 'notice') expect(actions.modalError.value).toBe('')
      else expect(actions.notice.value).toBeNull()
      expect(actions.userData.value).toEqual(activeUser)
      expect(actions[flag].value).toBe(false)
      expect(resetForm).not.toHaveBeenCalled()
      expect(axios.get).not.toHaveBeenCalled()
      expect(onSuspendSuccess).not.toHaveBeenCalled()
      expect(onRevokeSuccess).not.toHaveBeenCalled()
      expect(emit).not.toHaveBeenCalled()
    })

    it('suppresses an error that arrives after the drawer closes', async () => {
      const { actions, props, emit } = setup()
      const response = deferred()
      axios[method].mockReturnValueOnce(response.promise)
      const mutation = invoke(actions)

      props.isOpen = false
      response.reject(apiError('Galat permintaan lama'))
      await mutation

      expect(actions.notice.value).toBeNull()
      expect(actions.modalError.value).toBe('')
      expect(actions[flag].value).toBe(false)
      expect(emit).not.toHaveBeenCalled()
    })

    it('signals a saved mutation without applying it to the newly selected user', async () => {
      const onSuspendSuccess = vi.fn()
      const onRevokeSuccess = vi.fn()
      const { actions, props, emit } = setup({ onSuspendSuccess, onRevokeSuccess })
      const resetForm = vi.fn()
      const response = deferred()
      actions.adjustmentFormRef.value = { resetForm }
      axios[method].mockReturnValueOnce(response.promise)
      const mutation = invoke(actions)

      const nextUser = { id: 'another-user', status: 'ACTIVE', wallet: { balance: 18 } }
      props.userId = nextUser.id
      actions.userData.value = structuredClone(nextUser)
      response.resolve({ data: { user: { status: 'SUSPENDED' }, message: 'Permintaan lama tersimpan' } })
      await mutation

      expect(actions.userData.value).toEqual(nextUser)
      expect(actions.notice.value).toBeNull()
      expect(actions.modalError.value).toBe('')
      expect(actions[flag].value).toBe(false)
      expect(resetForm).not.toHaveBeenCalled()
      expect(axios.get).not.toHaveBeenCalled()
      expect(onSuspendSuccess).not.toHaveBeenCalled()
      expect(onRevokeSuccess).not.toHaveBeenCalled()
      expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
    })
  })

  it('suppresses a token notice if the user changes during the follow-up refresh', async () => {
    const { actions, props, emit } = setup()
    const refresh = deferred()
    const resetForm = vi.fn()
    actions.adjustmentFormRef.value = { resetForm }
    axios.post.mockResolvedValueOnce({ data: { message: 'Penyesuaian lama tersimpan' } })
    axios.get.mockReturnValueOnce(refresh.promise)

    const adjust = actions.adjustTokens(adjustment)
    await Promise.resolve()
    expect(axios.get).toHaveBeenCalledExactlyOnceWith(userPath)
    expect(resetForm).toHaveBeenCalledOnce()

    props.userId = 'another-user'
    refresh.resolve(userResponse({ ...activeUser, wallet: { balance: 13 } }))
    await adjust

    expect(actions.userData.value).toBeNull()
    expect(actions.notice.value).toBeNull()
    expect(actions.tokenLoading.value).toBe(false)
    expect(emit).toHaveBeenCalledExactlyOnceWith('user-updated')
  })
})
