import { createApp, defineComponent, h, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import InsufficientTokenModal from '../src/components/workspace/InsufficientTokenModal.vue'
import DashboardView from '../src/views/DashboardView.vue'
import { useAuthStore } from '../src/stores/auth.js'

const routerMock = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), defaults: { headers: { common: {} } } },
}))

vi.mock('vue-router', () => ({
  useRouter: () => routerMock,
  useRoute: () => ({ fullPath: '/dashboard', query: {} }),
}))

function stubComponent(name, props = [], emits = []) {
  return defineComponent({
    name,
    props,
    emits,
    setup(p, { emit }) {
      return () => h('div', { 'data-stub': name }, emits.map((ev) => h('button', { 'data-emit': ev, onClick: () => emit(ev) }, ev)))
    },
  })
}

vi.mock('../src/components/AppNavbar.vue', () => ({ default: stubComponent('AppNavbar') }))
vi.mock('../src/views/UploadSessionModal.vue', () => ({ default: stubComponent('UploadSessionModal') }))
vi.mock('../src/components/TrackClassificationCard.vue', () => ({ default: stubComponent('TrackClassificationCard') }))
vi.mock('../src/components/HealthScoreGauge.vue', () => ({
  default: stubComponent('HealthScoreGauge', ['healthScore', 'estimatedTokens', 'isRescanning'], ['rescan']),
}))
vi.mock('../src/components/DiagnosticTrackCard.vue', () => ({ default: stubComponent('DiagnosticTrackCard') }))
vi.mock('../src/components/audio/MultitrackAuditionPanel.vue', () => ({ default: stubComponent('MultitrackAuditionPanel') }))
vi.mock('../src/components/workspace/DeleteSessionModal.vue', () => ({ default: stubComponent('DeleteSessionModal') }))
vi.mock('../src/components/workspace/CustomRepairModal.vue', () => ({
  default: defineComponent({
    props: ['open', 'session', 'customSettings', 'isRepairing'],
    emits: ['close', 'submit'],
    setup(props, { emit }) {
      return () => props.open
        ? h('div', { 'data-testid': 'custom-repair-stub' }, [
            h('button', { 'data-testid': 'submit-custom-repair', onClick: () => emit('submit') }, 'Terapkan Perbaikan Kustom'),
          ])
        : null
    },
  }),
}))
vi.mock('../src/components/ui/RetroSelect.vue', () => ({ default: stubComponent('RetroSelect') }))

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
  await nextTick()
}

describe('InsufficientTokenModal & DashboardView 402 handling', () => {
  let cleanups = []

  beforeEach(() => {
    document.body.innerHTML = ''
    localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    while (cleanups.length) cleanups.pop()()
    document.body.innerHTML = ''
  })

  it('renders InsufficientTokenModal details and emits navigation actions for member and guest', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const onClose = vi.fn()
    const onGoBilling = vi.fn()
    const onGoRegister = vi.fn()

    const Wrapper = defineComponent({
      data: () => ({ isGuest: false }),
      render() {
        return h(InsufficientTokenModal, {
          open: true,
          message: 'Saldo token tidak mencukupi.',
          balance: 1,
          isGuest: this.isGuest,
          onClose,
          onGoBilling,
          onGoRegister,
        })
      },
    })

    const app = createApp(Wrapper)
    const vm = app.mount(host)
    cleanups.push(() => app.unmount())
    await nextTick()

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Token Polaris Tidak Mencukupi')
    expect(dialog.textContent).toContain('Saldo token tidak mencukupi.')
    expect(dialog.textContent).toContain('1 Token')

    const billingBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes('Top Up / Klaim Token'))
    billingBtn.click()
    expect(onGoBilling).toHaveBeenCalledTimes(1)

    vm.isGuest = true
    await nextTick()
    const regBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes('Daftar Akun'))
    regBtn.click()
    expect(onGoRegister).toHaveBeenCalledTimes(1)
  })

  it('opens InsufficientTokenModal when repair-auto, repair-custom, or PDF report returns HTTP 402', async () => {
    const sampleSession = {
      id: 'sess-1',
      title: 'Mix Session 1',
      status: 'DIAGNOSED',
      healthScore: 86,
      estimatedTokens: 5,
      tracks: [
        {
          id: 'trk-1',
          fileName: '03_Snare_Top.wav',
          channelType: 'Mono',
          detectedLabel: 'Drums: Snare',
          diagnosticResult: { healthStatus: 'Critical', hasPolarityInvert: true },
        },
      ],
      trackPairs: [],
    }

    axios.get.mockImplementation(async (url) => {
      if (url === '/api/v1/auth/me') return { data: { user: { id: 'u1', email: 'eng@example.test', isGuest: false }, wallet: { balance: 0 } } }
      if (url === '/api/v1/wallet/details') return { data: { balance: 0, transactions: [] } }
      if (url === '/api/v1/sessions') return { data: { sessions: [sampleSession] } }
      return { data: {} }
    })

    const pinia = createPinia()
    setActivePinia(pinia)
    const auth = useAuthStore()
    auth.setAuth({ id: 'u1', email: 'eng@example.test', isGuest: false }, 'jwt', 0)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(DashboardView)
    app.use(pinia)
    app.component('router-link', defineComponent({ props: ['to'], setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) }))
    app.mount(host)
    cleanups.push(() => app.unmount())
    await settle()

    // 1. Auto repair returns 402
    axios.post.mockRejectedValueOnce({
      response: {
        status: 402,
        data: { error: 'Saldo token tidak mencukupi untuk melakukan perbaikan audio. Saldo Anda: 1 Token, dibutuhkan: 5 Token.' },
      },
    })
    const repairBtn = [...host.querySelectorAll('button')].find((b) => b.textContent.includes('Terapkan Perbaikan ('))
    repairBtn.click()
    await settle()

    let dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Token Polaris Tidak Mencukupi')
    expect(dialog.textContent).toContain('Saldo token tidak mencukupi untuk melakukan perbaikan audio.')
    expect(dialog.textContent).toMatch(/Saldo token saat ini\s*0 Token/)
    expect(dialog.textContent).not.toMatch(/Saldo Anda:|dibutuhkan:/i)
    expect(host.querySelector('[role="status"]').textContent).not.toMatch(/Saldo Anda:|dibutuhkan:/i)

    // Navigate to billing from modal
    const topUpBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes('Top Up / Klaim Token'))
    topUpBtn.click()
    await nextTick()
    expect(routerMock.push).toHaveBeenCalledWith('/billing')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    // 2. Custom repair returns 402 -> closes CustomRepairModal and opens InsufficientTokenModal
    const customOpenBtn = [...host.querySelectorAll('button')].find((b) => b.textContent.includes('Kustomisasi Perbaikan'))
    customOpenBtn.click()
    await nextTick()
    expect(document.body.querySelector('[data-testid="custom-repair-stub"]')).not.toBeNull()

    axios.post.mockRejectedValueOnce({
      response: {
        status: 402,
        data: { error: 'Saldo token tidak mencukupi untuk melakukan perbaikan audio. Saldo Anda: 0 Token, dibutuhkan: 5 Token.' },
      },
    })
    document.body.querySelector('[data-testid="submit-custom-repair"]').click()
    await settle()
    expect(document.body.querySelector('[data-testid="custom-repair-stub"]')).toBeNull()
    dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Token Polaris Tidak Mencukupi')
    expect(dialog.textContent).not.toMatch(/Saldo Anda:|dibutuhkan:/i)

    // Close modal
    const closeBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes('Tutup'))
    closeBtn.click()
    await nextTick()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    // 3. PDF Report download returns 402 Blob -> opens InsufficientTokenModal
    const pdfBlob = new Blob([JSON.stringify({ error: 'Saldo token tidak mencukupi untuk unduh laporan PDF. Saldo Anda: 0 Token, dibutuhkan: 2 Token.' })], { type: 'application/json' })
    axios.get.mockRejectedValueOnce({
      response: { status: 402, data: pdfBlob },
    })
    const pdfBtn = [...host.querySelectorAll('button')].find((b) => b.textContent.includes('Unduh Laporan PDF (2 Token)'))
    pdfBtn.click()
    await settle()
    dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('unduh laporan PDF')
    expect(dialog.textContent).not.toMatch(/Saldo Anda:|dibutuhkan:/i)
  })
})
