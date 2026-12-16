import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import router from '../src/router/index.js'

const member = { email: 'engineer@polaris.test', role: 'AUDIO_ENGINEER' }
const guest = { email: 'guest@polaris.audio', role: 'AUDIO_ENGINEER', isGuest: true }
const admin = { email: 'admin@polaris.test', role: 'ADMIN' }

function setSession(user, token = 'test-session-token') {
  if (token) localStorage.setItem('polaris_token', token)
  if (user) localStorage.setItem('polaris_user', JSON.stringify(user))
}

beforeEach(async () => {
  localStorage.clear()
  await router.replace('/')
})

afterEach(() => {
  localStorage.clear()
})

describe('Polaris route guards', () => {
  it.each([
    { name: 'signed-out visitor', user: null, token: null, path: '/admin' },
    { name: 'session without a user', user: null, token: 'test-session-token', path: '/admin/users' },
    { name: 'studio guest', user: guest, token: 'test-session-token', path: '/admin/transactions' },
    { name: 'studio member', user: member, token: 'test-session-token', path: '/admin/users' },
  ])('redirects a $name from $path to the studio', async ({ user, token, path }) => {
    setSession(user, token)

    await router.push(path)

    expect(router.currentRoute.value.fullPath).toBe('/dashboard')
    expect(router.currentRoute.value.redirectedFrom?.path).toBe(path)
  })

  it.each([
    ['/admin', '/admin/users', 'AdminUsers'],
    ['/admin/transactions', '/admin/transactions', 'AdminTransactions'],
  ])('takes an administrator from %s to %s', async (requestPath, destination, routeName) => {
    setSession(admin)

    await router.push(requestPath)

    expect(router.currentRoute.value).toMatchObject({ path: destination, name: routeName })
  })

  it.each(['/dashboard', '/dashboard/', '/workbench', '/billing', '/wallet'])(
    'redirects an administrator away from the studio route %s',
    async (path) => {
      setSession(admin)

      await router.push(path)

      expect(router.currentRoute.value.path).toBe('/admin/users')
      expect(router.currentRoute.value.redirectedFrom?.path).toBe(path)
    },
  )

  it('allows a studio member into the workbench', async () => {
    setSession(member)

    await router.push('/workbench')

    expect(router.currentRoute.value).toMatchObject({ path: '/workbench', name: 'AudioWorkbench' })
  })

  it('resolves the wallet URL to billing for a studio member', async () => {
    setSession(member)

    await router.push('/wallet')

    expect(router.currentRoute.value.path).toBe('/wallet')
    expect(router.currentRoute.value.matched[0]?.aliasOf?.path).toBe('/billing')
  })

  it.each([
    { name: 'studio member', user: member, path: '/login', destination: '/dashboard' },
    { name: 'administrator', user: admin, path: '/register', destination: '/admin/users' },
  ])('sends a signed-in $name from $path to $destination', async ({ user, path, destination }) => {
    setSession(user)

    await router.push(path)

    expect(router.currentRoute.value.path).toBe(destination)
    expect(router.currentRoute.value.redirectedFrom?.path).toBe(path)
  })

  it.each([
    { name: 'studio guest', user: guest, token: 'test-session-token', path: '/register', query: {} },
    { name: 'signed-out visitor', user: null, token: null, path: '/login', query: {} },
    { name: 'member resetting a password', user: member, token: 'test-session-token', path: '/login', query: { resetToken: 'reset-link-token' } },
    { name: 'administrator returning from OAuth', user: admin, token: 'test-session-token', path: '/login', query: { oauthError: 'access_denied' } },
  ])('preserves the account form for a $name', async ({ user, token, path, query }) => {
    setSession(user, token)

    await router.push({ path, query })

    expect(router.currentRoute.value).toMatchObject({ path, query })
    expect(router.currentRoute.value.redirectedFrom).toBeUndefined()
  })

  it.each([
    ['/verify-email', { token: 'email-verification-token' }],
    ['/auth/google/callback', { code: 'google-callback-code' }],
  ])('keeps %s and its query accessible before signing in', async (path, query) => {
    await router.push({ path, query })

    expect(router.currentRoute.value).toMatchObject({ path, query })
    expect(router.currentRoute.value.matched.map((route) => route.path)).toEqual([path])
  })
})
