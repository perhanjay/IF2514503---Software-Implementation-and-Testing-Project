import { createApp, defineComponent, h, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import BillingView from '../src/views/BillingView.vue'
import AdminUsersView from '../src/views/AdminUsersView.vue'
import AdminTransactionsView from '../src/views/AdminTransactionsView.vue'
import UploadSessionModal from '../src/views/UploadSessionModal.vue'
import * as presignedUploadUtil from '../src/utils/presignedUpload.js'
import { useAuthStore } from '../src/stores/auth.js'

const routerMock = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), defaults: { headers: { common: {} } } },
}))

vi.mock('vue-router', () => ({ useRouter: () => routerMock }))

function componentStub({ props = [], emits = [], render } = {}) {
  return defineComponent({ props, emits, setup: render })
}

vi.mock('../src/components/AppNavbar.vue', () => ({
  default: componentStub({ render: () => () => h('nav', { 'data-testid': 'navbar' }) }),
}))

vi.mock('../src/components/billing/WalletBalanceCard.vue', () => ({
  default: componentStub({
    props: ['balance', 'transactions', 'loading'],
    render: (props) => () => h('div', { 'data-testid': 'wallet-card', 'data-balance': props.balance }, String(props.balance)),
  }),
}))

vi.mock('../src/components/billing/TokenPackageSelector.vue', () => ({
  default: componentStub({
    props: ['modelValue', 'packages', 'loading', 'error', 'checkoutLoading', 'checkingStatus', 'activeOrder', 'isGuest'],
    emits: ['update:modelValue', 'checkout', 'check-status', 'cancel-order', 'retry'],
    render: (props, { emit }) => () => h('section', {
      'data-testid': 'package-selector',
      'data-selected': props.modelValue,
      'data-order': props.activeOrder?.orderId || '',
      'data-redirect': props.activeOrder?.redirectUrl || '',
      'data-guest': String(props.isGuest),
    }, [
      h('button', { onClick: () => emit('update:modelValue', 'PKG-10') }, 'select package'),
      h('button', { onClick: () => emit('checkout') }, 'checkout'),
      h('button', { onClick: () => emit('check-status') }, 'check-status'),
      h('button', { onClick: () => emit('cancel-order') }, 'cancel order'),
      h('button', { onClick: () => emit('retry') }, 'retry packages'),
      h('span', { 'data-testid': 'package-error' }, props.error || ''),
    ]),
  }),
}))

vi.mock('../src/components/billing/TokenLedgerCard.vue', () => ({
  default: componentStub({
    props: ['transactions', 'loading', 'error'], emits: ['refresh'],
    render: (props, { emit }) => () => h('section', { 'data-testid': 'ledger', 'data-count': props.transactions.length }, [
      h('span', props.error || ''), h('button', { onClick: () => emit('refresh') }, 'refresh wallet'),
    ]),
  }),
}))

vi.mock('../src/components/ui/RetroSelect.vue', () => ({
  default: componentStub({
    props: ['modelValue', 'options', 'ariaLabel'], emits: ['update:modelValue'],
    render: (props, { emit }) => () => h('div', { 'data-testid': 'retro-select', 'data-label': props.ariaLabel },
      props.options.map((option) => h('button', {
        type: 'button', 'data-value': option.value,
        onClick: () => emit('update:modelValue', option.value),
      }, option.label))),
  }),
}))

vi.mock('../src/components/admin/AdminUsersDirectory.vue', () => ({
  default: componentStub({
    props: ['users', 'loading', 'error', 'pagination', 'currentPage', 'hasActiveFilters'],
    emits: ['manage-user', 'page-change', 'retry', 'clear-filters'],
    render: (props, { emit }) => () => h('section', {
      'data-testid': 'users-directory',
      'data-page': props.currentPage,
      'data-pages': props.pagination.totalPages,
      'data-filtered': String(props.hasActiveFilters),
      'data-users': props.users.map((user) => user.id).join(','),
    }, [
      h('span', props.error || ''),
      h('button', { 'data-action': 'page-two', onClick: () => emit('page-change', 2) }, 'page two'),
      h('button', { 'data-action': 'page-one', onClick: () => emit('page-change', 1) }, 'page one'),
      h('button', { 'data-action': 'invalid-page', onClick: () => emit('page-change', 99) }, 'invalid page'),
      h('button', { 'data-action': 'manage-user', onClick: () => emit('manage-user', 'user-7') }, 'manage user'),
      h('button', { 'data-action': 'clear-filters', onClick: () => emit('clear-filters') }, 'clear filters'),
      h('button', { 'data-action': 'retry', onClick: () => emit('retry') }, 'retry users'),
    ]),
  }),
}))

vi.mock('../src/components/admin/AdminTransactionsDirectory.vue', () => ({
  default: componentStub({
    props: ['transactions', 'loading', 'error', 'pagination', 'currentPage', 'hasActiveFilters'],
    emits: ['open-user', 'page-change', 'retry', 'clear-filters'],
    render: (props, { emit }) => () => h('section', {
      'data-testid': 'transactions-directory',
      'data-page': props.currentPage,
      'data-pages': props.pagination.totalPages,
      'data-filtered': String(props.hasActiveFilters),
      'data-ids': props.transactions.map((tx) => tx.id).join(','),
    }, [
      h('span', props.error || ''),
      h('button', { 'data-action': 'page-two', onClick: () => emit('page-change', 2) }, 'page two'),
      h('button', { 'data-action': 'page-one', onClick: () => emit('page-change', 1) }, 'page one'),
      h('button', { 'data-action': 'invalid-page', onClick: () => emit('page-change', 99) }, 'invalid page'),
      h('button', { 'data-action': 'open-empty-user', onClick: () => emit('open-user', null) }, 'open empty user'),
      h('button', { 'data-action': 'open-user', onClick: () => emit('open-user', 'user-8') }, 'open user'),
      h('button', { 'data-action': 'clear-filters', onClick: () => emit('clear-filters') }, 'clear filters'),
      h('button', { 'data-action': 'retry', onClick: () => emit('retry') }, 'retry transactions'),
    ]),
  }),
}))

vi.mock('../src/components/admin/UserSupportDrawer.vue', () => ({
  default: componentStub({
    props: ['userId', 'isOpen'], emits: ['close', 'user-updated'],
    render: (props, { emit }) => () => h('aside', {
      'data-testid': 'support-drawer', 'data-user-id': props.userId || '', 'data-open': String(props.isOpen),
    }, [
      h('button', { onClick: () => emit('close') }, 'close drawer'),
      h('button', { onClick: () => emit('user-updated') }, 'updated'),
    ]),
  }),
}))

const defaultWallet = { balance: 10, transactions: [{ id: 'tx-1' }] }
const defaultPackages = [{ id: 'PKG-10', tokenAmount: 10 }]
const defaultUsersResponse = {
  users: [{ id: 'user-1', name: 'Ada' }],
  pagination: { page: 1, limit: 20, total: 41, totalPages: 3 },
  stats: { totalUsers: 41, activeEngineers: 30, suspendedAccounts: 2 },
}
const defaultTransactionsResponse = {
  transactions: [{ id: 'tx-1', type: 'TOPUP' }],
  pagination: { page: 1, limit: 20, total: 41, totalPages: 3 },
  metrics: { totalInCirculation: 100, totalPurchased: 40, totalBurned: 20, totalGrants: 60 },
}

function mount(component, initializeAuth) {
  const host = document.createElement('div')
  const pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  initializeAuth?.(auth)
  const app = createApp(component)
  app.use(pinia)
  app.component('router-link', defineComponent({
    props: ['to'], setup(props, { slots }) { return () => h('a', { href: props.to }, slots.default?.()) },
  }))
  app.mount(host)
  return { host, auth, unmount: () => app.unmount() }
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
  await nextTick()
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('billing and admin views', () => {
  let mounted = []

  beforeEach(() => {
    localStorage.clear()
    delete axios.defaults.headers.common.Authorization
    axios.get.mockReset()
    axios.post.mockReset()
    routerMock.push.mockReset()
    axios.get.mockImplementation(async (url) => {
      if (url === '/api/v1/wallet/details') return { data: defaultWallet }
      if (url === '/api/v1/payments/packages') return { data: { packages: defaultPackages } }
      if (url === '/api/v1/payments/orders/order-1/status') return { data: { id: 'order-1', status: 'PAID' } }
      if (url === '/api/v1/auth/me') return { data: { user: { id: 'member-1' }, wallet: { balance: 10 } } }
      if (url === '/api/v1/admin/users') return { data: defaultUsersResponse }
      if (url === '/api/v1/admin/transactions') return { data: defaultTransactionsResponse }
      throw new Error(`Unexpected GET ${url}`)
    })
    axios.post.mockImplementation(async (url) => {
      if (url === '/api/v1/auth/guest-session') return { data: { user: { isGuest: true }, token: 'guest-token', wallet: { balance: 2 } } }
      if (url === '/api/v1/wallet/claim-daily') return { data: { message: 'Daily tokens claimed' } }
      if (url === '/api/v1/payments/checkout') return { data: { orderId: 'order-1', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-1', package: { priceIdr: 25000 } } }
      return { data: {} }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    mounted.forEach((entry) => entry.unmount())
    mounted = []
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
    localStorage.clear()
    delete axios.defaults.headers.common.Authorization
  })

  function mountView(component, initializeAuth) {
    const entry = mount(component, initializeAuth)
    mounted.push(entry)
    return entry
  }

  it('loads billing wallet, packages, and current member identity', async () => {
    const { host, auth } = mountView(BillingView, (state) => {
      state.setAuth({ id: 'member-1', email: 'member@example.test' }, 'member-token', 1)
    })
    await settle()

    expect(axios.get).toHaveBeenCalledWith('/api/v1/auth/me')
    expect(axios.get).toHaveBeenCalledWith('/api/v1/wallet/details')
    expect(axios.get).toHaveBeenCalledWith('/api/v1/payments/packages')
    expect(auth.walletBalance).toBe(10)
    expect(host.querySelector('[data-testid="wallet-card"]').dataset.balance).toBe('10')
    expect(host.querySelector('[data-testid="package-selector"]').dataset.selected).toBe('PKG-10')
  })

  it('initializes guest mode and routes guest purchase and daily-claim attempts', async () => {
    const { host } = mountView(BillingView)
    await settle()

    expect(axios.post).toHaveBeenCalledWith('/api/v1/auth/guest-session')
    expect(host.textContent).toContain('Mode Tamu')
    expect(host.querySelector('[data-testid="package-selector"]').dataset.guest).toBe('true')
    host.querySelector('[data-testid="package-selector"] button').nextElementSibling.click()
    await nextTick()
    expect(routerMock.push).toHaveBeenCalledWith('/login')
    Array.from(host.querySelectorAll('button')).find((button) => button.textContent.includes('Klaim Token Harian')).click()
    await nextTick()
    expect(routerMock.push).toHaveBeenCalledWith('/register')
  })

  it('claims daily tokens, refreshes wallet, and shows claim errors', async () => {
    const { host, auth } = mountView(BillingView, (state) => {
      state.setAuth({ id: 'member-2', email: 'member@example.test' }, 'token', 3)
    })
    await settle()
    axios.post.mockResolvedValueOnce({ data: { message: 'Claim successful' } })

    const claim = [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Klaim Token Harian'))
    claim.click()
    await settle()
    expect(host.querySelector('[role="status"]').textContent).toContain('Claim successful')
    expect(axios.get).toHaveBeenCalledWith('/api/v1/wallet/details')

    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Already claimed today' } } })
    claim.click()
    await settle()
    expect(host.querySelector('[role="alert"]').textContent).toContain('Already claimed today')
  })

  it('starts checkout with Midtrans redirectUrl, checks order status without calling webhook, refreshes balance, and dismisses notice', async () => {
    const { host } = mountView(BillingView, (state) => {
      state.setAuth({ id: 'member-3', email: 'member@example.test' }, 'token', 4)
    })
    await settle()
    const selector = host.querySelector('[data-testid="package-selector"]')
    selector.querySelector('button').click()
    await nextTick()
    selector.querySelectorAll('button')[1].click()
    await settle()
    expect(axios.post).toHaveBeenCalledWith('/api/v1/payments/checkout', { packageId: 'PKG-10' })
    expect(selector.dataset.order).toBe('order-1')
    expect(selector.dataset.redirect).toBe('https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-1')

    selector.querySelectorAll('button')[2].click()
    await settle()
    expect(axios.get).toHaveBeenCalledWith('/api/v1/payments/orders/order-1/status')
    expect(axios.post).not.toHaveBeenCalledWith('/api/v1/payments/webhook', expect.anything())
    expect(selector.dataset.order).toBe('')
    const notice = host.querySelector('[role="status"]')
    expect(notice.textContent).toContain('Pembayaran Midtrans berhasil dikonfirmasi')
    notice.querySelector('button[aria-label="Tutup pemberitahuan"]').click()
    await nextTick()
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('shows checkout and order status failures as notifications', async () => {
    const { host } = mountView(BillingView, (state) => {
      state.setAuth({ id: 'member-4', email: 'member@example.test' }, 'token', 4)
    })
    await settle()
    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Checkout unavailable' } } })
    host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
    await settle()
    expect(host.querySelector('[role="status"]').textContent).toContain('Checkout unavailable')

    axios.post.mockResolvedValueOnce({ data: { orderId: 'order-2', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-2', package: { priceIdr: 10000 } } })
    host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
    await settle()
    axios.get.mockRejectedValueOnce(new Error('status failed'))
    host.querySelector('[data-testid="package-selector"] button:nth-of-type(3)').click()
    await settle()
    expect(host.querySelector('[role="status"]').textContent).toContain('Gagal memeriksa status pembayaran')
  })

  it('polls order status cleanly, handles FAILED/EXPIRED/404, guards stale polls, and stops timers on cancel/unmount', async () => {
    vi.useFakeTimers()
    try {
      const { host, unmount } = mountView(BillingView, (state) => {
        state.setAuth({ id: 'member-poll', email: 'member@example.test' }, 'token', 4)
      })
      await settle()

      // Start checkout -> begins 5s polling; verify FAILED terminates polling
      axios.post.mockResolvedValueOnce({ data: { orderId: 'order-fail', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/fail' } })
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
      await settle()
      expect(host.querySelector('[data-testid="package-selector"]').dataset.order).toBe('order-fail')

      axios.get.mockResolvedValueOnce({ data: { id: 'order-fail', status: 'FAILED' } })
      await vi.advanceTimersByTimeAsync(5000)
      await settle()
      expect(axios.get).toHaveBeenCalledWith('/api/v1/payments/orders/order-fail/status')
      expect(host.querySelector('[data-testid="package-selector"]').dataset.order).toBe('')
      expect(host.querySelector('[role="status"]').textContent).toContain('kedaluwarsa atau gagal')

      // Stale poll response must not clobber a newly started checkout order
      let resolveStalePoll
      axios.post.mockResolvedValueOnce({ data: { orderId: 'order-old', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/old' } })
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
      await settle()
      axios.get.mockImplementationOnce(() => new Promise((resolve) => { resolveStalePoll = resolve }))
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(3)').click()
      await nextTick()

      axios.post.mockResolvedValueOnce({ data: { orderId: 'order-new', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/new' } })
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
      await settle()
      resolveStalePoll({ data: { id: 'order-old', status: 'EXPIRED' } })
      await settle()
      expect(host.querySelector('[data-testid="package-selector"]').dataset.order).toBe('order-new')

      // 404 from silent polling stops further interval polls
      const getCallsBefore404 = axios.get.mock.calls.length
      axios.get.mockRejectedValueOnce({ response: { status: 404 } })
      await vi.advanceTimersByTimeAsync(5000)
      await settle()
      expect(axios.get.mock.calls.length).toBe(getCallsBefore404 + 1)
      await vi.advanceTimersByTimeAsync(10000)
      await settle()
      expect(axios.get.mock.calls.length).toBe(getCallsBefore404 + 1)

      // cancel-order clears activeOrder and stops timer
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(4)').click()
      await nextTick()
      expect(host.querySelector('[data-testid="package-selector"]').dataset.order).toBe('')
      await vi.advanceTimersByTimeAsync(10000)
      await settle()
      expect(axios.get.mock.calls.length).toBe(getCallsBefore404 + 1)

      // Unmounting while checkout is in-flight must not start an orphaned polling interval
      let resolveInFlightCheckout
      axios.post.mockImplementationOnce(() => new Promise((resolve) => { resolveInFlightCheckout = resolve }))
      host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
      await nextTick()
      const callsAtUnmount = axios.get.mock.calls.length
      unmount()
      resolveInFlightCheckout({ data: { orderId: 'order-unmounted', redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/u' } })
      await settle()
      await vi.advanceTimersByTimeAsync(10000)
      await settle()
      expect(axios.get.mock.calls.length).toBe(callsAtUnmount)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows fallback wallet and package errors, then reloads both and preserves the default package', async () => {
    axios.post.mockRejectedValueOnce(new Error('guest unavailable'))
    axios.get.mockRejectedValueOnce(new Error('wallet unavailable'))
    axios.get.mockRejectedValueOnce({ response: { data: { error: 'Catalog maintenance' } } })
    const { host } = mountView(BillingView)
    await settle()
    expect(host.textContent).toContain('Tidak dapat terhubung ke layanan dompet token.')
    expect(host.textContent).toContain('Catalog maintenance')
    expect(console.warn).toHaveBeenCalledWith('Guest initialization failed', expect.any(Error))

    const button = (label) => [...host.querySelectorAll('button')].find((node) => node.textContent === label)
    button('refresh wallet').click()
    axios.get.mockResolvedValueOnce({ data: { packages: [{ id: 'PKG-25' }] } })
    button('retry packages').click()
    await settle()
    expect(host.querySelector('[data-testid="package-selector"]').dataset.selected).toBe('PKG-25')
    expect(host.querySelector('[data-testid="ledger"]').dataset.count).toBe('1')

    axios.get.mockResolvedValueOnce({ data: {} })
    button('retry packages').click()
    await settle()
    expect(host.querySelector('[data-testid="package-error"]').textContent).toBe('')
  })

  it('offers account administration and reports network failures for token actions', async () => {
    axios.get.mockImplementation(async (url) => {
      if (url === '/api/v1/auth/me') return { data: { user: { id: 'admin', role: 'ADMIN' }, wallet: { balance: 10 } } }
      if (url === '/api/v1/wallet/details') return { data: defaultWallet }
      throw new Error('catalog offline')
    })
    const { host } = mountView(BillingView, (state) => state.setAuth({ id: 'admin', role: 'ADMIN' }, 'token', 10))
    await settle()
    expect(host.querySelector('a[href="/admin/users"]').textContent.trim()).toBe('Admin Users')
    expect(host.querySelector('[data-testid="package-error"]').textContent).toContain('Tidak dapat mengambil daftar paket Midtrans')

    axios.post.mockRejectedValueOnce(new Error('daily claim offline'))
    const claim = [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Klaim Token Harian'))
    claim.click()
    await settle()
    expect(host.querySelector('[role="alert"]').textContent).toContain('Gagal klaim token harian')

    axios.post.mockRejectedValueOnce(new Error('checkout offline'))
    host.querySelector('[data-testid="package-selector"] button:nth-of-type(2)').click()
    await settle()
    expect(host.querySelector('[role="status"]').textContent).toContain('Gagal memulai checkout Midtrans')
  })

  it('skips overlapping polls and discards a failed poll after cancellation', async () => {
    vi.useFakeTimers()
    const { host } = mountView(BillingView, (state) => state.setAuth({ id: 'member' }, 'token', 10))
    await settle()
    const selector = host.querySelector('[data-testid="package-selector"]')
    const [, checkout, , cancel] = selector.querySelectorAll('button')
    checkout.click()
    await settle()

    const pending = deferred()
    axios.get.mockImplementationOnce(() => pending.promise)
    const requestsBeforePolling = axios.get.mock.calls.length
    await vi.advanceTimersByTimeAsync(10000)
    expect(axios.get).toHaveBeenCalledTimes(requestsBeforePolling + 1)

    cancel.click()
    pending.reject({ response: { status: 404, data: { error: 'Order expired' } } })
    await settle()
    await vi.advanceTimersByTimeAsync(10000)
    expect(axios.get).toHaveBeenCalledTimes(requestsBeforePolling + 1)
    expect(selector.dataset.order).toBe('')
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('expires pending notices and stops silent polling after the attempt limit', async () => {
    vi.useFakeTimers()
    const { host } = mountView(BillingView, (state) => state.setAuth({ id: 'member' }, 'token', 10))
    await settle()
    const selector = host.querySelector('[data-testid="package-selector"]')
    const [, checkout, checkStatus] = selector.querySelectorAll('button')
    checkStatus.click()
    expect(axios.get.mock.calls.some(([url]) => url.includes('/status'))).toBe(false)
    checkout.click()
    await settle()
    const paymentStatus = '/api/v1/payments/orders/order-1/status'
    const pending = deferred()
    axios.get.mockImplementation((url) => {
      expect(url).toBe(paymentStatus)
      return Promise.resolve({ data: { status: 'PENDING' } })
    })
    axios.get.mockImplementationOnce(() => pending.promise)
    checkStatus.click()
    checkStatus.click()
    expect(axios.get.mock.calls.filter(([url]) => url === paymentStatus)).toHaveLength(1)
    pending.resolve({ data: { status: 'PENDING' } })
    await settle()
    expect(host.querySelector('[role="status"]').textContent).toContain('masih menunggu')
    await vi.advanceTimersByTimeAsync(610000)
    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(axios.get.mock.calls.filter(([url]) => url === paymentStatus)).toHaveLength(121)
  })

  it('loads admin user records, filters, paginates, clears filters, and manages a user', async () => {
    const { host } = mountView(AdminUsersView)
    await settle()
    expect(axios.get).toHaveBeenCalledWith('/api/v1/admin/users', { params: { page: 1, limit: 20 } })
    expect(host.textContent).toContain('Manajemen Pengguna')

    const roleSelect = [...host.querySelectorAll('[data-testid="retro-select"]')]
      .find((node) => node.dataset.label === 'Filter peran pengguna')
    roleSelect.querySelector('[data-value="ADMIN"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', {
      params: { page: 1, limit: 20, role: 'ADMIN' },
    })
    const directory = host.querySelector('[data-testid="users-directory"]')
    directory.querySelector('button').click()
    await settle()
    expect(directory.dataset.page).toBe('2')
    directory.querySelector('[data-action="manage-user"]').click()
    await nextTick()
    expect(host.querySelector('[data-testid="support-drawer"]').dataset.userId).toBe('user-7')
    expect(host.querySelector('[data-testid="support-drawer"]').dataset.open).toBe('true')
    directory.querySelector('[data-action="clear-filters"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', { params: { page: 1, limit: 20 } })
  })

  it('debounces user search and displays fetch errors', async () => {
    vi.useFakeTimers()
    const { host } = mountView(AdminUsersView)
    await settle()
    const search = host.querySelector('[aria-label="Cari nama atau email pengguna"]')
    search.value = '  ada@example.test  '
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', {
      params: { page: 1, limit: 20, q: 'ada@example.test' },
    })
    host.querySelector('[aria-label="Hapus pencarian"]').click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', { params: { page: 1, limit: 20 } })

    axios.get.mockRejectedValueOnce({ response: { data: { error: 'Directory unavailable' } } })
    host.querySelector('[data-testid="users-directory"] button:last-child').click()
    await settle()
    expect(host.querySelector('[role="alert"]').textContent).toContain('Directory unavailable')
    host.querySelector('[role="alert"] button[aria-label="Tutup notifikasi"]').click()
    await nextTick()
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('covers user filter no-ops, page boundaries, drawer events, and default response data', async () => {
    const { host } = mountView(AdminUsersView)
    await settle()
    const callsAfterInitial = axios.get.mock.calls.length
    const selects = Array.from(host.querySelectorAll('[data-testid="retro-select"]'))
    const roleSelect = selects.find((node) => node.dataset.label === 'Filter peran pengguna')
    const statusSelect = selects.find((node) => node.dataset.label === 'Filter status pengguna')

    roleSelect.querySelector('[data-value="ALL"]').click()
    host.querySelector('[data-action="page-one"]').click()
    host.querySelector('[data-action="invalid-page"]').click()
    await settle()
    expect(axios.get).toHaveBeenCalledTimes(callsAfterInitial)

    statusSelect.querySelector('[data-value="SUSPENDED"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', {
      params: { page: 1, limit: 20, status: 'SUSPENDED' },
    })
    const filteredCount = axios.get.mock.calls.length
    statusSelect.querySelector('[data-value="SUSPENDED"]').click()
    await settle()
    expect(axios.get).toHaveBeenCalledTimes(filteredCount)

    host.querySelector('[data-action="manage-user"]').click()
    await nextTick()
    const drawer = host.querySelector('[data-testid="support-drawer"]')
    expect(drawer.dataset.open).toBe('true')
    drawer.querySelector('button').click()
    await nextTick()
    expect(drawer.dataset.open).toBe('false')
    drawer.querySelectorAll('button')[1].click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', {
      params: { page: 1, limit: 20, status: 'SUSPENDED' },
    })

    axios.get.mockResolvedValueOnce({ data: {} })
    host.querySelector('[data-action="retry"]').click()
    await settle()
    expect(host.querySelector('[data-testid="users-directory"]').dataset.users).toBe('')
    expect(host.querySelector('[data-testid="users-directory"]').dataset.pages).toBe('1')
  })

  it('clears user search and filters without scheduling a duplicate fetch', async () => {
    vi.useFakeTimers()
    const { host } = mountView(AdminUsersView)
    await settle()
    const search = host.querySelector('[aria-label="Cari nama atau email pengguna"]')
    search.value = 'ada'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    host.querySelector('[data-action="clear-filters"]').click()
    await settle()
    const countAfterClear = axios.get.mock.calls.length
    await vi.advanceTimersByTimeAsync(300)
    await settle()

    expect(countAfterClear).toBe(2)
    expect(axios.get).toHaveBeenCalledTimes(countAfterClear)
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/users', { params: { page: 1, limit: 20 } })
  })

  it.each(['success', 'failure'])('ignores stale user request %s after a newer filter request completes', async (outcome) => {
    const pending = deferred()
    axios.get.mockImplementationOnce(() => pending.promise)
    const { host } = mountView(AdminUsersView)
    await nextTick()
    const statusSelect = Array.from(host.querySelectorAll('[data-testid="retro-select"]'))
      .find((node) => node.dataset.label === 'Filter status pengguna')
    statusSelect.querySelector('[data-value="ACTIVE"]').click()
    await settle()
    expect(host.querySelector('[data-testid="users-directory"]').dataset.users).toBe('user-1')

    if (outcome === 'success') pending.resolve({ data: { users: [{ id: 'stale-user' }] } })
    else pending.reject({ response: { data: { error: 'stale failure' } } })
    await settle()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.querySelector('[data-testid="users-directory"]').dataset.users).toBe('user-1')
    expect(host.querySelector('[data-testid="users-directory"]').textContent).not.toContain('stale failure')
  })

  it('loads and filters admin transactions, paginates, and opens account support', async () => {
    const { host } = mountView(AdminTransactionsView)
    await settle()
    expect(axios.get).toHaveBeenCalledWith('/api/v1/admin/transactions', { params: { page: 1, limit: 20 } })
    expect(host.textContent).toContain('Audit Transaksi Token')
    const filter = [...host.querySelectorAll('[aria-label="Filter tipe transaksi"] button')]
      .find((button) => button.textContent === 'Pengembalian')
    filter.click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', {
      params: { page: 1, limit: 20, type: 'REFUND' },
    })
    const directory = host.querySelector('[data-testid="transactions-directory"]')
    directory.querySelector('button').click()
    await settle()
    expect(directory.dataset.page).toBe('2')
    directory.querySelector('[data-action="open-empty-user"]').click()
    await nextTick()
    expect(host.querySelector('[data-testid="support-drawer"]').dataset.open).toBe('false')
    directory.querySelector('[data-action="open-user"]').click()
    await nextTick()
    const drawer = host.querySelector('[data-testid="support-drawer"]')
    expect(drawer.dataset.userId).toBe('user-8')
    drawer.querySelector('button').click()
    await nextTick()
    expect(drawer.dataset.open).toBe('false')
    drawer.querySelectorAll('button')[1].click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', {
      params: { page: 2, limit: 20, type: 'REFUND' },
    })
    directory.querySelector('[data-action="clear-filters"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', { params: { page: 1, limit: 20 } })
  })

  it('requests separate filters for manual deductions and usage in the admin audit', async () => {
    const { host } = mountView(AdminTransactionsView)
    await settle()
    const filters = [...host.querySelectorAll('[aria-label="Filter tipe transaksi"] button')]
    for (const [label, source] of [['Deduction', 'admin'], ['Pemakaian', 'usage']]) {
      const filter = filters.find((button) => button.textContent === label)
      expect(filter).toBeDefined()
      filter.click()
      await settle()
      expect(filter.getAttribute('aria-pressed')).toBe('true')
      expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', {
        params: { page: 1, limit: 20, type: 'DEDUCTION', source },
      })
    }
  })

  it('covers transaction filter no-ops, page boundaries, retry errors, and fallback response data', async () => {
    const { host } = mountView(AdminTransactionsView)
    await settle()
    const initialCalls = axios.get.mock.calls.length
    host.querySelector('[aria-label="Filter tipe transaksi"] button[aria-pressed="true"]').click()
    host.querySelector('[data-action="page-one"]').click()
    host.querySelector('[data-action="invalid-page"]').click()
    await settle()
    expect(axios.get).toHaveBeenCalledTimes(initialCalls)

    axios.get.mockRejectedValueOnce({ response: { data: { error: 'Ledger refresh failed' } } })
    host.querySelector('[data-action="retry"]').click()
    await settle()
    const alert = host.querySelector('[role="alert"]')
    expect(alert.textContent).toContain('Ledger refresh failed')
    alert.querySelector('button[aria-label="Tutup notifikasi"]').click()
    await nextTick()
    expect(host.querySelector('[role="alert"]')).toBeNull()

    axios.get.mockResolvedValueOnce({ data: {} })
    host.querySelector('[data-action="retry"]').click()
    await settle()
    expect(host.querySelector('[data-testid="transactions-directory"]').dataset.ids).toBe('')
    expect(host.querySelector('[data-testid="transactions-directory"]').dataset.pages).toBe('1')
  })

  it('debounces and trims transaction search, then clears without another delayed request', async () => {
    vi.useFakeTimers()
    const { host } = mountView(AdminTransactionsView)
    await settle()
    const search = host.querySelector('[aria-label="Cari transaksi token"]')
    search.value = '  order-42  '
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', {
      params: { page: 1, limit: 20, q: 'order-42' },
    })
    host.querySelector('[aria-label="Bersihkan pencarian"]').click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', { params: { page: 1, limit: 20 } })

    search.value = 'order-99'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    host.querySelector('[data-action="clear-filters"]').click()
    await settle()
    const countAfterClear = axios.get.mock.calls.length
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(axios.get).toHaveBeenCalledTimes(countAfterClear)
    expect(axios.get).toHaveBeenLastCalledWith('/api/v1/admin/transactions', { params: { page: 1, limit: 20 } })
  })

  it.each(['success', 'failure'])('ignores stale transaction request %s after a newer filter response', async (outcome) => {
    const pending = deferred()
    axios.get.mockImplementationOnce(() => pending.promise)
    const { host } = mountView(AdminTransactionsView)
    await nextTick()
    host.querySelector('[aria-label="Filter tipe transaksi"] button:not([aria-pressed="true"])').click()
    await settle()
    expect(host.querySelector('[data-testid="transactions-directory"]').dataset.ids).toBe('tx-1')

    if (outcome === 'success') pending.resolve({ data: { transactions: [{ id: 'stale-tx' }] } })
    else pending.reject({ response: { data: { error: 'stale failure' } } })
    await settle()
    expect(host.querySelector('[data-testid="transactions-directory"]').dataset.ids).toBe('tx-1')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.querySelector('[data-testid="transactions-directory"]').textContent).not.toContain('stale failure')
  })

  it.each([
    ['users', AdminUsersView, 'Gagal memuat direktori pengguna'],
    ['transactions', AdminTransactionsView, 'Gagal memuat rekam jejak transaksi token'],
  ])('recovers the %s directory from an initial network failure', async (resource, component, message) => {
    axios.get.mockRejectedValueOnce(new Error('offline'))
    const { host } = mountView(component)
    await settle()
    const directory = host.querySelector(`[data-testid="${resource}-directory"]`)
    expect(directory.textContent).toContain(message)
    directory.querySelector('[data-action="clear-filters"]').click()
    expect(axios.get).toHaveBeenCalledTimes(1)

    directory.querySelector('[data-action="retry"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith(`/api/v1/admin/${resource}`, { params: { page: 1, limit: 20 } })
    expect(directory.textContent).not.toContain(message)

    directory.querySelector('[data-action="page-two"]').click()
    await settle()
    expect(directory.dataset.page).toBe('2')
    directory.querySelector('[data-action="clear-filters"]').click()
    await settle()
    expect(axios.get).toHaveBeenLastCalledWith(`/api/v1/admin/${resource}`, { params: { page: 1, limit: 20 } })
    expect(directory.dataset.page).toBe('1')
  })
})

describe('UploadSessionModal direct-to-R2 & ZIP routing', () => {
  const mounted = []

  beforeEach(() => {
    axios.post.mockReset()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    while (mounted.length) {
      mounted.pop().unmount()
    }
    document.body.innerHTML = ''
  })

  function mountModal() {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const emitted = { close: 0, uploaded: [] }
    const app = createApp({
      render: () => h(UploadSessionModal, {
        onClose: () => { emitted.close += 1 },
        onUploaded: (session) => { emitted.uploaded.push(session) },
      }),
    })
    app.mount(host)
    mounted.push(app)
    return { host, emitted }
  }

  function selectFiles(host, files) {
    const input = host.querySelector('input[type="file"]')
    Object.defineProperty(input, 'files', { value: files, configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  it('rejects mixing .zip and standalone audio without calling upload APIs, and keeps .zip on upload-direct', async () => {
    const { host, emitted } = mountModal()
    const wav = new File(['RIFF'], 'kick.wav', { type: 'audio/wav' })
    const zip = new File(['PK'], 'mix.zip', { type: 'application/zip' })

    selectFiles(host, [wav, zip])
    await nextTick()
    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await nextTick()
    expect(axios.post).not.toHaveBeenCalled()
    expect(host.textContent).toContain('.ZIP')

    axios.post.mockResolvedValueOnce({ data: { session: { id: 'sess-zip', status: 'READY' } } })
    selectFiles(host, [zip])
    await nextTick()
    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await new Promise((r) => setTimeout(r, 15))
    expect(axios.post).toHaveBeenCalledWith('/api/v1/sessions/upload-direct', expect.any(FormData), expect.any(Object))
    expect(emitted.uploaded).toEqual([{ id: 'sess-zip', status: 'READY' }])
  })

  it('uploads standalone audio directly to presigned URLs, retries only failed stems, and finalizes via complete-upload', async () => {
    const { host, emitted } = mountModal()
    const f1 = new File(['a'.repeat(100)], '01_Kick.wav', { type: 'audio/wav' })
    const f2 = new File(['b'.repeat(200)], '02_Snare.wav', { type: 'audio/wav' })
    const f3 = new File(['c'.repeat(150)], '03_Bass.wav', { type: 'audio/wav' })

    const uploadedUrls = []
    let failSecondOnce = true
    vi.spyOn(presignedUploadUtil, 'uploadFileToPresignedUrl').mockImplementation(async ({ file, uploadUrl, onProgress }) => {
      uploadedUrls.push(file.name)
      if (file.name === '02_Snare.wav' && failSecondOnce) {
        failSecondOnce = false
        throw Object.assign(new Error('Koneksi R2 terputus'), { statusCode: 0, isNetworkError: true })
      }
      onProgress?.({ loaded: file.size, total: file.size })
      return { status: 200, etag: `"etag-${file.name}"`, url: uploadUrl }
    })

    axios.post.mockImplementation(async (url) => {
      if (url === '/api/v1/sessions/upload-init') {
        return {
          data: {
            session: { id: 'sess-direct-1', status: 'UPLOADING' },
            presignedUrls: [
              { trackId: 't1', fileName: '01_Kick.wav', fileKey: 'sessions/sess-direct-1/staging/t1-01_Kick.wav', contentType: 'audio/wav', uploadUrl: 'https://r2.test/1' },
              { trackId: 't2', fileName: '02_Snare.wav', fileKey: 'sessions/sess-direct-1/staging/t2-02_Snare.wav', contentType: 'audio/wav', uploadUrl: 'https://r2.test/2' },
              { trackId: 't3', fileName: '03_Bass.wav', fileKey: 'sessions/sess-direct-1/staging/t3-03_Bass.wav', contentType: 'audio/wav', uploadUrl: 'https://r2.test/3' },
            ],
          },
        }
      }
      if (url === '/api/v1/sessions/sess-direct-1/complete-upload') {
        return { data: { session: { id: 'sess-direct-1', status: 'READY' } } }
      }
      throw new Error(`Unexpected POST ${url}`)
    })

    selectFiles(host, [f1, f2, f3])
    await nextTick()
    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await new Promise((r) => setTimeout(r, 25))
    await nextTick()

    // Initial attempt uploaded 1,2,3 (2 failed), did NOT call complete-upload yet
    expect(uploadedUrls).toEqual(['01_Kick.wav', '02_Snare.wav', '03_Bass.wav'])
    expect(axios.post).not.toHaveBeenCalledWith('/api/v1/sessions/sess-direct-1/complete-upload')
    expect(emitted.uploaded).toEqual([])
    expect(host.textContent).toContain('02_Snare.wav')

    // Click inline "Ulangi" on failed row -> uploads ONLY 02_Snare.wav, then calls complete-upload
    const inlineRetryBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Ulangi')
    expect(inlineRetryBtn).toBeTruthy()
    inlineRetryBtn.click()
    await new Promise((r) => setTimeout(r, 25))
    await nextTick()

    expect(uploadedUrls).toEqual(['01_Kick.wav', '02_Snare.wav', '03_Bass.wav', '02_Snare.wav'])
    expect(axios.post).toHaveBeenCalledWith('/api/v1/sessions/sess-direct-1/complete-upload')
    expect(emitted.uploaded).toEqual([{ id: 'sess-direct-1', status: 'READY' }])
  })

  it('recovers cleanly from 403 expired presigned URL via inline Ulangi without deadlocking or stranding completed stems, and infers empty MIME for .flac', async () => {
    const { host, emitted } = mountModal()
    const f1 = new File(['a'.repeat(50)], '01_Kick.flac', { type: '' })
    const f2 = new File(['b'.repeat(50)], '02_Snare.flac', { type: '' })

    let attempt = 0
    let initCalls = 0
    const uploadedTargets = []
    vi.spyOn(presignedUploadUtil, 'uploadFileToPresignedUrl').mockImplementation(async ({ file, uploadUrl, contentType, onProgress }) => {
      uploadedTargets.push({ name: file.name, url: uploadUrl, contentType })
      if (attempt === 1 && file.name === '02_Snare.flac') {
        attempt += 1
        throw Object.assign(new Error('Expired'), { statusCode: 403, isExpired: true })
      }
      attempt += 1
      onProgress?.({ loaded: file.size, total: file.size })
      return { status: 200 }
    })

    axios.delete = vi.fn().mockResolvedValue({ data: {} })
    let failCompleteOnce = true
    axios.post.mockImplementation(async (url, body) => {
      if (url === '/api/v1/sessions/upload-init') {
        initCalls += 1
        expect(body.files.every((f) => f.type === 'audio/flac')).toBe(true)
        const sid = `sess-${initCalls}`
        return {
          data: {
            session: { id: sid, status: 'UPLOADING' },
            presignedUrls: [
              { trackId: `t1-${sid}`, fileName: '01_Kick.flac', fileKey: `sessions/${sid}/staging/t1-01_Kick.flac`, contentType: 'audio/flac', uploadUrl: `https://r2.test/${sid}/1` },
              { trackId: `t2-${sid}`, fileName: '02_Snare.flac', fileKey: `sessions/${sid}/staging/t2-02_Snare.flac`, contentType: 'audio/flac', uploadUrl: `https://r2.test/${sid}/2` },
            ],
          },
        }
      }
      if (url === '/api/v1/sessions/sess-2/complete-upload') {
        if (failCompleteOnce) {
          failCompleteOnce = false
          const e = new Error('Transient completion glitch')
          e.response = { data: { error: 'Finalisasi sementara gagal' } }
          throw e
        }
        return { data: { session: { id: 'sess-2', status: 'READY' } } }
      }
      throw new Error(`Unexpected POST ${url}`)
    })

    selectFiles(host, [f1, f2])
    await nextTick()
    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await new Promise((r) => setTimeout(r, 25))
    await nextTick()

    // 403 triggered full reset & best-effort cleanup of sess-1; user clicks inline "Ulangi" without deadlock
    expect(axios.delete).toHaveBeenCalledWith('/api/v1/sessions/sess-1')
    const inlineRetry = Array.from(host.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Ulangi')
    expect(inlineRetry).toBeTruthy()
    inlineRetry.click()
    await new Promise((r) => setTimeout(r, 30))
    await nextTick()

    // Both stems re-uploaded to sess-2; complete-upload failed transiently -> "Selesaikan Unggahan" finishes without re-uploading
    expect(initCalls).toBe(2)
    expect(uploadedTargets.filter((u) => u.url.startsWith('https://r2.test/sess-2/')).map((u) => u.name)).toEqual(['01_Kick.flac', '02_Snare.flac'])
    expect(host.querySelector('[data-testid="upload-submit-btn"]').textContent).toContain('Selesaikan Unggahan')

    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await new Promise((r) => setTimeout(r, 25))
    await nextTick()

    expect(uploadedTargets.length).toBe(4)
    expect(emitted.uploaded).toEqual([{ id: 'sess-2', status: 'READY' }])
  })

  it('uploads standalone stems concurrently (bounded concurrency <= 4) and completes once all finish', async () => {
    const { host, emitted } = mountModal()
    const files = [1, 2, 3, 4, 5].map((i) => new File(['x'.repeat(32)], `0${i}_Stem.wav`, { type: 'audio/wav' }))

    let active = 0
    let maxActive = 0
    vi.spyOn(presignedUploadUtil, 'uploadFileToPresignedUrl').mockImplementation(async ({ file, onProgress }) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 15))
      active -= 1
      onProgress?.({ loaded: file.size, total: file.size })
      return { status: 200 }
    })

    axios.post.mockImplementation(async (url) => {
      if (url === '/api/v1/sessions/upload-init') {
        return {
          data: {
            session: { id: 'sess-conc', status: 'UPLOADING' },
            presignedUrls: files.map((f, idx) => ({
              trackId: `t${idx + 1}`,
              fileName: f.name,
              fileKey: `sessions/sess-conc/staging/t${idx + 1}-${f.name}`,
              contentType: 'audio/wav',
              uploadUrl: `https://r2.test/conc/${idx + 1}`,
            })),
          },
        }
      }
      if (url === '/api/v1/sessions/sess-conc/complete-upload') {
        return { data: { session: { id: 'sess-conc', status: 'READY' } } }
      }
      throw new Error(`Unexpected POST ${url}`)
    })

    selectFiles(host, files)
    await nextTick()
    host.querySelector('[data-testid="upload-submit-btn"]').click()
    await new Promise((r) => setTimeout(r, 80))
    await nextTick()

    expect(maxActive).toBeGreaterThan(1)
    expect(maxActive).toBeLessThanOrEqual(4)
    expect(emitted.uploaded).toEqual([{ id: 'sess-conc', status: 'READY' }])
  })
})
