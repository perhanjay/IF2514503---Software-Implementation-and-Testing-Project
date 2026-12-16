import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import { useAuthStore } from '../src/stores/auth.js'

vi.mock('axios', () => ({
  default: { get: vi.fn(), defaults: { headers: { common: {} } } },
}))

describe('auth store state and persistence', () => {
  let store

  beforeEach(() => {
    localStorage.clear()
    delete axios.defaults.headers.common.Authorization
    axios.get.mockReset()
    setActivePinia(createPinia())
    store = useAuthStore()
  })

  afterEach(() => {
    localStorage.clear()
    delete axios.defaults.headers.common.Authorization
  })

  it('persists authentication state and configures the bearer header', () => {
    const user = { id: 'u-1', email: 'engineer@example.test' }

    store.setAuth(user, 'token-1', 12)

    expect(store.user).toEqual(user)
    expect(store.token).toBe('token-1')
    expect(store.walletBalance).toBe(12)
    expect(store.isAuthenticated).toBe(true)
    expect(store.isGuest).toBe(false)
    expect(JSON.parse(localStorage.getItem('polaris_user'))).toEqual(user)
    expect(localStorage.getItem('polaris_token')).toBe('token-1')
    expect(localStorage.getItem('polaris_wallet_balance')).toBe('12')
    expect(axios.defaults.headers.common.Authorization).toBe('Bearer token-1')
  })

  it('restores the persisted session and bearer header on startup', async () => {
    const user = { id: 'u-persisted', email: 'restored@example.test' }
    localStorage.setItem('polaris_user', JSON.stringify(user))
    localStorage.setItem('polaris_token', 'persisted-token')
    localStorage.setItem('polaris_wallet_balance', '17')
    vi.resetModules()

    const { useAuthStore: useRestoredAuthStore } = await import('../src/stores/auth.js')
    const restored = useRestoredAuthStore(createPinia())

    expect(restored.user).toEqual(user)
    expect(restored.isAuthenticated).toBe(true)
    expect(restored.token).toBe('persisted-token')
    expect(restored.walletBalance).toBe(17)
    expect(axios.defaults.headers.common.Authorization).toBe('Bearer persisted-token')
  })

  it('updates the wallet balance in memory and local storage', () => {
    store.updateBalance(23)

    expect(store.walletBalance).toBe(23)
    expect(localStorage.getItem('polaris_wallet_balance')).toBe('23')
  })

  it('clears user, token, balance, persistence, and authorization on logout', () => {
    store.setAuth({ id: 'u-2' }, 'token-2', 4)

    store.logout()

    expect(store.user).toBeNull()
    expect(store.token).toBeNull()
    expect(store.walletBalance).toBe(0)
    expect(store.isAuthenticated).toBe(false)
    expect(localStorage.getItem('polaris_user')).toBeNull()
    expect(localStorage.getItem('polaris_token')).toBeNull()
    expect(localStorage.getItem('polaris_wallet_balance')).toBeNull()
    expect(axios.defaults.headers.common.Authorization).toBeUndefined()
  })

  it.each([
    [null, true],
    [{ isGuest: true }, true],
    [{ email: 'guest@polaris.audio' }, true],
    [{ email: 'guest-123@guest.polaris.audio' }, true],
    [{ email: 'user@example.test' }, false],
  ])('classifies guest state for user %j', (user, expected) => {
    store.user = user

    expect(store.isGuest).toBe(expected)
  })

  it('refreshes the current user and wallet from the API', async () => {
    store.setAuth({ id: 'u-3' }, 'token-3', 1)
    axios.get.mockResolvedValue({ data: { user: { id: 'u-3', name: 'Ada' }, wallet: { balance: 18 } } })

    await store.fetchMe()

    expect(axios.get).toHaveBeenCalledWith('/api/v1/auth/me')
    expect(store.user.name).toBe('Ada')
    expect(store.walletBalance).toBe(18)
    expect(axios.defaults.headers.common.Authorization).toBe('Bearer token-3')
  })

  it('skips refresh without a token and logs out when the API returns 401', async () => {
    await store.fetchMe()
    expect(axios.get).not.toHaveBeenCalled()

    store.setAuth({ id: 'u-4' }, 'expired-token', 9)
    axios.get.mockRejectedValue({ response: { status: 401 } })
    await store.fetchMe()

    expect(store.isAuthenticated).toBe(false)
    expect(store.user).toBeNull()
    expect(localStorage.getItem('polaris_token')).toBeNull()
  })

  it.each([
    new Error('Network offline'),
    { response: { status: 503 } },
  ])('keeps the current session when refreshing fails with %j', async (failure) => {
    const user = { id: 'u-retry', email: 'retry@example.test' }
    store.setAuth(user, 'retry-token', 8)
    axios.get.mockRejectedValueOnce(failure)

    await store.fetchMe()

    expect(axios.get).toHaveBeenCalledWith('/api/v1/auth/me')
    expect(store.user).toEqual(user)
    expect(store.walletBalance).toBe(8)
    expect(store.token).toBe('retry-token')
    expect(localStorage.getItem('polaris_token')).toBe('retry-token')
    expect(axios.defaults.headers.common.Authorization).toBe('Bearer retry-token')
  })
})
