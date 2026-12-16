import { flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { createPinia } from 'pinia'
import { io } from 'socket.io-client'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DiagnosticTrackCard from '../src/components/DiagnosticTrackCard.vue'
import HealthScoreGauge from '../src/components/HealthScoreGauge.vue'
import TrackClassificationCard from '../src/components/TrackClassificationCard.vue'
import MultitrackAuditionPanel from '../src/components/audio/MultitrackAuditionPanel.vue'
import WaveformPlayerCanvas from '../src/components/audio/WaveformPlayerCanvas.vue'
import RetroSelect from '../src/components/ui/RetroSelect.vue'
import { useStemAudioPlayer } from '../src/composables/useStemAudioPlayer.js'
import { useAuthStore } from '../src/stores/auth.js'
import DashboardView from '../src/views/DashboardView.vue'
import UploadSessionModal from '../src/views/UploadSessionModal.vue'

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    defaults: { headers: { common: {} } },
  },
}))

vi.mock('socket.io-client', () => ({ io: vi.fn() }))

const sessionApi = '/api/v1/sessions/studio-1'
const engineer = { id: 'engineer-1', name: 'Studio Engineer', role: 'AUDIO_ENGINEER' }

function makeSession(overrides = {}) {
  return {
    id: 'studio-1',
    title: 'Band / Mix',
    status: 'READY',
    healthScore: null,
    estimatedTokens: 5,
    tracks: [
      { id: 'track-a', fileName: 'kick.wav', isStereo: false, durationSec: 2 },
      { id: 'track-b', fileName: 'overheads.wav', isStereo: true, durationSec: 2 },
    ],
    trackPairs: [],
    ...overrides,
  }
}

function makeClassifiedSession() {
  const session = makeSession()
  session.tracks[0].detectedLabel = 'Drums: Kick'
  session.tracks[0].waveformPeaksJson = { confidence: 0.72 }
  session.tracks[1].detectedLabel = 'Drums: Overhead'
  return session
}

function makeAuditedSession() {
  const session = makeClassifiedSession()
  session.healthScore = 62
  session.tracks[0].diagnosticResult = {
    healthStatus: 'Critical',
    phaseCorrelation: -0.4,
    hasPolarityInvert: true,
    truePeakDbfs: -0.5,
  }
  session.tracks[1].diagnosticResult = { healthStatus: 'Warning', phaseCorrelation: 0.25, hasFakeStereo: true }
  return session
}

function control(wrapper, label, selector = 'button') {
  const match = wrapper.findAll(selector).find((element) => element.text() === label)
  expect(match, `Missing control: ${label}`).toBeDefined()
  return match
}

async function choose(wrapper, label, option) {
  await wrapper.get(`button[aria-label="${label}"]`).trigger('click')
  const list = wrapper.get(`[role="listbox"][aria-label="${label}"]`)
  await control(list, option, '[role="option"]').trigger('click')
}

function mockAuditionBrowser() {
  const sampleRate = 48_000
  const duration = 8
  const samples = new Float32Array(sampleRate * duration).fill(0.25)
  const audioParam = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  })
  const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() })
  const audioSources = []
  const audioContext = {
    state: 'running',
    currentTime: 0,
    destination: audioNode(),
    close: vi.fn().mockResolvedValue(undefined),
    createGain: () => ({ ...audioNode(), gain: audioParam() }),
    createStereoPanner: () => ({ ...audioNode(), pan: audioParam() }),
    createChannelSplitter: audioNode,
    createChannelMerger: audioNode,
    createAnalyser: () => ({ ...audioNode(), getFloatTimeDomainData: (out) => out.fill(0.1) }),
    createBufferSource() {
      const source = { ...audioNode(), start: vi.fn(), stop: vi.fn() }
      audioSources.push(source)
      return source
    },
    decodeAudioData: vi.fn().mockResolvedValue({
      duration,
      length: samples.length,
      sampleRate,
      numberOfChannels: 1,
      getChannelData: () => samples,
    }),
  }
  vi.stubGlobal('AudioContext', function AudioContext() { return audioContext })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }))

  const drawingMethods = [
    'save', 'restore', 'setTransform', 'fillRect', 'beginPath', 'moveTo', 'lineTo',
    'stroke', 'fillText', 'quadraticCurveTo', 'closePath', 'fill', 'setLineDash',
  ]
  const drawingContext = Object.fromEntries(drawingMethods.map((method) => [method, vi.fn()]))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(drawingContext)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
  const pendingFrames = new Map()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback) => {
    pendingFrames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id) => pendingFrames.delete(id))

  function drawFrame() {
    const scheduled = [...pendingFrames.values()]
    pendingFrames.clear()
    for (const draw of scheduled) draw(0)
  }

  return { audioContext, audioSources, drawingContext, drawFrame }
}

describe('Studio Dashboard', () => {
  let pinia
  let router
  let mockSocket
  let socketListeners
  let apiGet
  let wrapper
  let media

  beforeEach(async () => {
    localStorage.clear()
    vi.resetAllMocks()
    pinia = createPinia()
    const routeComponent = { template: '<div />' }
    router = createRouter({
      history: createMemoryHistory(),
      routes: ['/dashboard', '/admin/users', '/billing', '/register']
        .map((path) => ({ path, component: routeComponent })),
    })
    await router.push('/dashboard')

    socketListeners = new Map()
    mockSocket = {
      connected: false,
      on: vi.fn((event, listener) => socketListeners.set(event, listener)),
      disconnect: vi.fn(),
    }
    io.mockReturnValue(mockSocket)
    apiGet = new Map([
      ['/api/v1/auth/me', { user: engineer, wallet: { balance: 12 } }],
      ['/api/v1/wallet/details', { balance: 12, transactions: [] }],
    ])
    axios.get.mockImplementation(async (url) => {
      if (!apiGet.has(url)) throw new Error(`Unexpected GET: ${url}`)
      return { data: apiGet.get(url) }
    })

    media = undefined
    useStemAudioPlayer().invalidateCache()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function () {
      media = this
      this.dispatchEvent(new Event('playing'))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () {
      this.dispatchEvent(new Event('pause'))
    })
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    useAuthStore(pinia).logout()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  async function openDashboard(sessions = [makeSession()], user = engineer, stubs = {}) {
    apiGet.set('/api/v1/sessions', { sessions })
    if (user) {
      useAuthStore(pinia).setAuth(user, 'fixture-session', 12)
      apiGet.set('/api/v1/auth/me', { user, wallet: { balance: 12 } })
    }
    wrapper = mount(DashboardView, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: { AppNavbar: true, UploadSessionModal: true, teleport: true, ...stubs },
      },
    })
    await flushPromises()
    for (const card of wrapper.findAll('article[id^="session-card-"]')) {
      card.element.scrollIntoView = vi.fn()
    }
    return wrapper
  }

  function sessionCard() {
    return wrapper.get('#session-card-studio-1')
  }

  function selectStep(step) {
    return wrapper.get(`#session-tab-studio-1-${step}`).trigger('click')
  }

  const useJobTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

  it.each([
    { name: 'existing sessions', sessions: [makeSession()] },
    { name: 'an empty account', sessions: [] },
  ])('shows loading until the workspace receives $name', async ({ sessions }) => {
    const getFromFixtures = axios.get.getMockImplementation()
    let finish
    const pending = new Promise((resolve) => { finish = resolve })
    axios.get.mockImplementation((url) => url === '/api/v1/sessions' ? pending : getFromFixtures(url))
    const dashboard = await openDashboard()

    expect(dashboard.get('[role="status"]').text()).toContain('Memuat sesi multitrack')
    expect(control(dashboard, 'Memuat...').element.disabled).toBe(true)
    expect(dashboard.text()).not.toContain('0 Sesi')
    expect(dashboard.text()).not.toContain('Belum ada sesi multitrack')

    finish({ data: { sessions } })
    await flushPromises()
    expect(dashboard.find('[role="status"]').exists()).toBe(false)
    expect(control(dashboard, 'Segarkan').element.disabled).toBe(false)
    expect(dashboard.text()).toContain(`${sessions.length} Sesi`)
    if (sessions.length) expect(sessionCard().text()).toContain('Band / Mix')
    else expect(dashboard.text()).toContain('Belum ada sesi multitrack')
  })

  it('keeps the loaded cards visible while refreshing the session list', async () => {
    const dashboard = await openDashboard()
    let finish
    axios.get.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await control(dashboard, 'Segarkan').trigger('click')

    expect(control(dashboard, 'Memuat...').element.disabled).toBe(true)
    expect(sessionCard().text()).toContain('Band / Mix')
    expect(dashboard.text()).toContain('1 Sesi')

    finish({ data: { sessions: [makeSession({ title: 'Updated mix' })] } })
    await flushPromises()
    expect(sessionCard().text()).toContain('Updated mix')
    expect(control(dashboard, 'Segarkan').element.disabled).toBe(false)
  })

  it('bootstraps the guest workspace, inserts an uploaded session, and toggles its details', async () => {
    const guest = { id: 'guest-1', isGuest: true }
    axios.post.mockResolvedValueOnce({ data: { user: guest, token: 'fixture-guest', wallet: { balance: 3 } } })
    apiGet.set('/api/v1/wallet/details', { balance: 3, transactions: [] })
    const dashboard = await openDashboard([], null)

    expect(axios.post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/guest-session')
    expect(io).toHaveBeenCalledWith(window.location.origin, expect.objectContaining({ auth: { token: 'fixture-guest' } }))
    expect(dashboard.text()).toContain('Sesi Studio Instan')
    expect(dashboard.get('a[href="/register"]').text()).toContain('Daftar Akun Permanen')
    expect(dashboard.text()).toContain('Belum ada sesi multitrack')

    await control(dashboard, 'Unggah Stem Pertama').trigger('click')
    dashboard.getComponent(UploadSessionModal).vm.$emit('uploaded', makeSession({ title: 'Fresh upload' }))
    await nextTick()
    expect(dashboard.findComponent(UploadSessionModal).exists()).toBe(false)
    const card = sessionCard()
    expect(card.get('h3').text()).toBe('Fresh upload')
    expect(card.text()).toContain('1 Stereo · 1 Mono')
    await control(card, 'Tutup Sesi').trigger('click')
    expect(card.find('[role="tabpanel"]').exists()).toBe(false)
    await control(card, 'Buka Sesi').trigger('click')
    expect(card.find('[role="tabpanel"]').exists()).toBe(true)
  })

  it('refreshes sessions for an upload without an ID and exposes admin navigation only for an admin', async () => {
    const admin = { ...engineer, role: 'ADMIN' }
    const dashboard = await openDashboard([], admin)
    expect(dashboard.find('a[href="/admin/users"]').exists()).toBe(true)

    await control(dashboard, 'Unggah Sesi Baru').trigger('click')
    apiGet.set('/api/v1/sessions', { sessions: [makeSession({ status: 'UPLOADING' })] })
    dashboard.getComponent(UploadSessionModal).vm.$emit('uploaded', {})
    await flushPromises()
    expect(sessionCard().text()).toContain('Unggahan Tertunda')
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(2)

    apiGet.set('/api/v1/sessions', { sessions: [makeSession()] })
    await control(dashboard, 'Segarkan').trigger('click')
    await flushPromises()
    expect(sessionCard().text()).toContain('Sesi Baru')
  })

  it('checks integrity and renders the verification summary for the selected session', async () => {
    await openDashboard([makeSession(), makeSession({ id: 'studio-2', title: 'Another mix' })])
    axios.post.mockResolvedValueOnce({
      data: { verificationSummary: { status: 'PASSED', sampleRateConsistency: '48 kHz', message: 'Semua trek sinkron.' } },
    })
    await control(sessionCard(), 'Verifikasi Integritas').trigger('click')
    await flushPromises()

    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/verify-integrity`)
    expect(sessionCard().text()).toContain('Integritas Sesi: PASSED')
    expect(sessionCard().text()).toContain('Semua trek sinkron.')
    expect(wrapper.get('#session-card-studio-2').text()).not.toContain('Integritas Sesi')
  })

  it('validates, retries, and saves an inline rename using keyboard actions', async () => {
    await openDashboard()
    const card = sessionCard()
    await card.get('[aria-label="Ubah judul sesi"]').trigger('click')
    let input = card.get('input[placeholder="Nama judul sesi..."]')
    await input.setValue('  ')
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.get('[role="status"]').text()).toContain('Judul sesi tidak boleh kosong')
    expect(axios.patch).not.toHaveBeenCalled()

    await input.trigger('keydown', { key: 'Escape' })
    expect(card.find('input[placeholder="Nama judul sesi..."]').exists()).toBe(false)
    await card.get('[aria-label="Ubah judul sesi"]').trigger('click')
    input = card.get('input[placeholder="Nama judul sesi..."]')
    expect(input.element.value).toBe('Band / Mix')
    await input.setValue('  Final Mix  ')
    axios.patch.mockRejectedValueOnce({ response: { data: { error: 'Judul sudah digunakan' } } })
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Judul sudah digunakan')
    expect(input.element.value).toBe('  Final Mix  ')

    axios.patch.mockRejectedValueOnce(new Error('offline'))
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal mengubah judul sesi')
    expect(input.element.value).toBe('  Final Mix  ')

    axios.patch.mockResolvedValueOnce({ data: {} })
    await card.get('button[title="Simpan Judul"]').trigger('click')
    await flushPromises()
    expect(axios.patch).toHaveBeenLastCalledWith(`${sessionApi}/title`, { title: 'Final Mix' })
    expect(card.get('h3').text()).toBe('Final Mix')
    await wrapper.get('[aria-label="Tutup pemberitahuan"]').trigger('click')
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('keeps the session on cancel or failed deletion and removes it after confirmation succeeds', async () => {
    await openDashboard()
    const remove = sessionCard().get('button[title="Hapus Sesi Multitrack"]')
    await remove.trigger('click')
    await control(wrapper.get('[role="dialog"]'), 'Batal').trigger('click')
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(axios.delete).not.toHaveBeenCalled()

    await remove.trigger('click')
    axios.delete.mockRejectedValueOnce({ response: { data: { error: 'Sesi sedang diproses' } } })
    await control(wrapper.get('[role="dialog"]'), 'Ya, Hapus').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Sesi sedang diproses')
    expect(sessionCard().exists()).toBe(true)

    axios.delete.mockRejectedValueOnce(new Error('offline'))
    await control(wrapper.get('[role="dialog"]'), 'Ya, Hapus').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal menghapus sesi')
    expect(sessionCard().exists()).toBe(true)

    axios.delete.mockResolvedValueOnce({ data: {} })
    await control(wrapper.get('[role="dialog"]'), 'Ya, Hapus').trigger('click')
    await flushPromises()
    expect(axios.delete).toHaveBeenLastCalledWith(sessionApi)
    expect(wrapper.find('#session-card-studio-1').exists()).toBe(false)
    expect(wrapper.text()).toContain('Belum ada sesi multitrack')
  })

  it('disables the delete button while a Studio repair is pending', async () => {
    await openDashboard([makeAuditedSession()])
    const remove = sessionCard().get('button[title="Hapus Sesi Multitrack"]')
    expect(remove.element.disabled).toBe(false)

    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Terapkan Perbaikan (5 Token)').trigger('click')
    await flushPromises()
    expect(remove.element.disabled).toBe(true)

    socketListeners.get('session:completed')({ sessionId: 'studio-1', session: makeSession({ status: 'REPAIRED' }) })
    await flushPromises()
    expect(remove.element.disabled).toBe(false)

    socketListeners.get('session:progress')({ sessionId: 'studio-1', operation: 'REPAIR', status: 'PROCESSING' })
    await nextTick()
    expect(remove.element.disabled).toBe(true)
    socketListeners.get('session:failed')({ sessionId: 'studio-1' })
    await nextTick()
    expect(remove.element.disabled).toBe(false)
  })

  it('shows Socket.IO classification progress and renders the completed track labels', async () => {
    useJobTimers()
    await openDashboard()
    mockSocket.connected = true
    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/classify`)
    expect(sessionCard().text()).toContain('Menyiapkan antrean klasifikasi AI')

    socketListeners.get('session:progress')({ sessionId: 'studio-1', progress: 48, message: 'Mengenali instrumen' })
    await nextTick()
    expect(control(sessionCard(), 'Menganalisis Audio (48%)...').element.disabled).toBe(true)
    expect(sessionCard().text()).toContain('Mengenali instrumen')

    socketListeners.get('session:completed')({ sessionId: 'studio-1', session: makeClassifiedSession() })
    await flushPromises()
    expect(sessionCard().text()).toContain('Terklasifikasi')
    expect(sessionCard().text()).toContain('Drums: Kick')
    expect(sessionCard().text()).not.toContain('Mengenali instrumen')
    await vi.advanceTimersByTimeAsync(4000)
    expect(axios.get).not.toHaveBeenCalledWith(`${sessionApi}/job-status`)
  })

  it('restores classification progress after reload and prevents a second classify request', async () => {
    useJobTimers()
    const endpoint = `${sessionApi}/job-status`
    const session = makeSession()
    await openDashboard([session])
    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()

    wrapper.unmount()
    const getFromFixtures = axios.get.getMockImplementation()
    let resolveStatus
    const pendingStatus = new Promise((resolve) => { resolveStatus = resolve })
    axios.get.mockImplementation((url) => url === endpoint ? pendingStatus : getFromFixtures(url))
    await openDashboard([{ ...session, status: 'PROCESSING' }])
    const waiting = control(sessionCard(), 'Sesi Sedang Diproses...')
    expect(waiting.element.disabled).toBe(true)
    waiting.element.click()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/classify`)
    expect(axios.get).toHaveBeenCalledWith(endpoint)

    resolveStatus({ data: { operation: 'CLASSIFY', status: 'PROCESSING', progress: 35, message: 'Mengenali instrumen' } })
    await flushPromises()
    expect(control(sessionCard(), 'Menganalisis Audio (35%)...').element.disabled).toBe(true)
    expect(sessionCard().text()).toContain('Mengenali instrumen')
    expect(sessionCard().text()).not.toContain('Klasifikasi Stem & Pasangan Belum Dijalankan')

    axios.get.mockImplementation(getFromFixtures)
    apiGet.set(endpoint, { operation: 'CLASSIFY', status: 'COMPLETED', session: makeClassifiedSession() })
    await vi.advanceTimersByTimeAsync(1500)

    expect(sessionCard().text()).toContain('Drums: Kick')
    expect(sessionCard().text()).not.toContain('Menganalisis Audio')
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/classify`)
  })

  it('falls back to job polling for audit progress and displays a terminal failure', async () => {
    useJobTimers()
    await openDashboard()
    await selectStep(2)
    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Jalankan Audit DSP Sekarang').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/diagnose`)

    axios.get.mockRejectedValueOnce(new Error('Jaringan terputus'))
    await vi.advanceTimersByTimeAsync(1500)
    expect(control(sessionCard(), 'Memindai Audio DSP (10%)...').element.disabled).toBe(true)
    apiGet.set(`${sessionApi}/job-status`, { status: 'PROCESSING', progress: 60, message: 'Menghitung fasa' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(control(sessionCard(), 'Memindai Audio DSP (60%)...').element.disabled).toBe(true)
    expect(sessionCard().text()).toContain('Menghitung fasa')

    apiGet.set(`${sessionApi}/job-status`, { status: 'FAILED', error: 'Worker audit gagal' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal menjalankan pemindaian diagnostik DSP')
    expect(control(sessionCard(), 'Jalankan Audit DSP Sekarang').element.disabled).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(axios.get.mock.calls.filter(([url]) => url === `${sessionApi}/job-status`)).toHaveLength(3)
  })

  it('refreshes the audit after polling completes without an updated session payload', async () => {
    useJobTimers()
    await openDashboard([makeAuditedSession()])
    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Pindai Ulang').trigger('click')
    await flushPromises()
    expect(control(sessionCard(), 'Memindai Ulang...').element.disabled).toBe(true)

    apiGet.set(`${sessionApi}/job-status`, { status: 'COMPLETED' })
    apiGet.set('/api/v1/sessions', { sessions: [{ ...makeAuditedSession(), healthScore: 84 }] })
    await vi.advanceTimersByTimeAsync(1500)
    expect(sessionCard().text()).toContain('Audit 84/100')
    expect(sessionCard().getComponent(HealthScoreGauge).props('rating')).toBe('WARNING')
    expect(control(sessionCard(), 'Pindai Ulang').element.disabled).toBe(false)
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(2)
  })

  it('restores the classification action after a socket failure and stops polling on unmount', async () => {
    useJobTimers()
    await openDashboard()
    axios.post.mockResolvedValue({ status: 202, data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()

    socketListeners.get('session:failed')({ sessionId: 'studio-1', error: 'Model tidak tersedia' })
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal menjalankan klasifikasi AI')
    expect(control(sessionCard(), 'Mulai Deteksi AI Sekarang').element.disabled).toBe(false)

    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    wrapper.unmount()
    wrapper = undefined
    await vi.advanceTimersByTimeAsync(4500)
    expect(mockSocket.disconnect).toHaveBeenCalledOnce()
    expect(axios.get).not.toHaveBeenCalledWith(`${sessionApi}/job-status`)
  })

  it('updates an instrument label and validates creating and removing a mic pair', async () => {
    await openDashboard([makeClassifiedSession()])
    const [kick] = sessionCard().findAllComponents(TrackClassificationCard)
    await control(kick, 'Ubah').trigger('click')
    await choose(kick, 'Pilih kategori instrumen', 'Drums: Toms')
    axios.patch.mockResolvedValueOnce({ data: { track: { instrumentLabel: 'Drums: Toms' } } })
    await control(kick, 'Simpan').trigger('click')
    await flushPromises()
    expect(axios.patch).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/tracks/track-a/label`, { label: 'Drums: Toms' })
    expect(kick.text()).toContain('Drums: Toms')

    const card = sessionCard()
    expect(control(card, 'Hubungkan').element.disabled).toBe(true)
    await choose(card, 'Pilih Trek Pertama (A)', 'kick.wav')
    await choose(card, 'Pilih Trek Kedua (B)', 'kick.wav')
    await control(card, 'Hubungkan').trigger('click')
    expect(wrapper.get('[role="status"]').text()).toContain('Trek A dan Trek B tidak boleh sama')
    expect(axios.post).not.toHaveBeenCalled()

    await choose(card, 'Pilih Trek Kedua (B)', 'overheads.wav')
    await choose(card, 'Pilih Tipe Pasangan', 'Snare Top / Bottom')
    const pair = { id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM' }
    axios.post.mockResolvedValueOnce({ data: { pair } })
    await control(card, 'Hubungkan').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/pairs`, {
      trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM',
    })
    expect(kick.text()).toContain('Dipasangkan: overheads.wav')

    axios.delete.mockResolvedValueOnce({ data: {} })
    await kick.get('[aria-label="Lepas Pasangan (Unpair)"]').trigger('click')
    await flushPromises()
    expect(axios.delete).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/pairs/pair-1`)
    expect(kick.text()).toContain('Trek Independen')
  })

  it('plays a classification preview, caches the source, and lets the user scrub and close it', async () => {
    apiGet.set(`${sessionApi}/audio-sources`, { tracks: [{ id: 'track-a', rawAudioUrl: '/kick-preview.mp3' }] })
    await openDashboard([makeClassifiedSession()])
    const [kick] = sessionCard().findAllComponents(TrackClassificationCard)

    await kick.get('[aria-label="Play stem kick.wav"]').trigger('click')
    await flushPromises()
    expect(media.getAttribute('src')).toBe('/kick-preview.mp3')
    expect(kick.text()).toContain('Playing')
    Object.defineProperty(media, 'duration', { configurable: true, value: 2 })
    media.dispatchEvent(new Event('loadedmetadata'))
    await kick.get('[aria-label="Navigasi waktu stem"]').setValue(0.5)
    expect(media.currentTime).toBe(0.5)
    await kick.get('[aria-label="Pause stem kick.wav"]').trigger('click')
    expect(kick.text()).toContain('Paused')

    await kick.get('[aria-label="Tutup Pemutar Stem"]').trigger('click')
    expect(kick.find('[aria-label="Navigasi waktu stem"]').exists()).toBe(false)
    await kick.get('[aria-label="Play stem kick.wav"]').trigger('click')
    await flushPromises()
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2)
    expect(axios.get.mock.calls.filter(([url]) => url === `${sessionApi}/audio-sources`)).toHaveLength(1)
  })

  it('finalizes classification, starts the DSP audit, and displays returned health and phase diagnostics', async () => {
    await openDashboard([makeClassifiedSession()])
    const audited = makeClassifiedSession()
    audited.healthScore = 62
    const diagnostics = [
      { trackId: 'track-a', healthStatus: 'Critical', phaseCorrelation: -0.4, hasPolarityInvert: true, truePeakDbfs: -0.5, crestFactor: 7.5 },
      { trackId: 'track-b', healthStatus: 'Clean', phaseCorrelation: 0.9, truePeakDbfs: -3, crestFactor: 12 },
    ]
    axios.post
      .mockResolvedValueOnce({ data: { session: makeClassifiedSession() } })
      .mockResolvedValueOnce({ data: {
        session: audited,
        sessionHealth: {
          health_score: 62, session_rating: 'CRITICAL', rating_label: 'Kritis & Butuh Perbaikan Fasa',
          total_tracks: 2, clean_tracks: 1, warning_tracks: 0, critical_tracks: 1, estimated_tokens: 5,
        },
        tracksDiagnostics: diagnostics,
      } })
    await control(sessionCard(), 'Konfirmasi & Lanjut ke Audit Fasa').trigger('click')
    await flushPromises()

    expect(axios.post.mock.calls).toEqual([
      [`${sessionApi}/finalize-classification`],
      [`${sessionApi}/diagnose`],
    ])
    expect(sessionCard().get('[role="tabpanel"]').attributes('aria-labelledby')).toBe('session-tab-studio-1-2')
    expect(sessionCard().getComponent(HealthScoreGauge).props('score')).toBe(62)
    const [kick] = sessionCard().findAllComponents(DiagnosticTrackCard)
    expect(kick.props('diagnostic')).toMatchObject(diagnostics[0])
    await control(kick, 'Rincian').trigger('click')
    expect(kick.text()).toContain('Fasa Batal (Out of Phase)')

    apiGet.set('/api/v1/wallet/details', { balance: 7 })
    axios.post.mockResolvedValueOnce({ data: { session: makeSession({ status: 'REPAIRED', healthScore: 96 }) } })
    await control(sessionCard(), 'Terapkan Perbaikan (5 Token)').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith(`${sessionApi}/repair-auto`)
    expect(sessionCard().text()).toContain('Siap Mixing')
    expect(sessionCard().getComponent(HealthScoreGauge).props('score')).toBe(96)
    expect(useAuthStore(pinia).walletBalance).toBe(7)
  })

  it('preselects custom repair from anomalies and submits the user’s modified settings', async () => {
    await openDashboard([makeAuditedSession()])
    await control(sessionCard(), 'Kustomisasi Perbaikan').trigger('click')
    const dialog = wrapper.get('[role="dialog"]')
    const polarity = dialog.findAll('label').find((label) => label.text().includes('Invert Polaritas'))
    expect(polarity.get('input').element.checked).toBe(true)
    await polarity.get('input').setValue(false)

    const repaired = makeAuditedSession()
    repaired.status = 'REPAIRED'
    repaired.healthScore = 91.4
    repaired.tracks[0].diagnosticResult = { healthStatus: 'Warning', hasDcOffset: true }
    repaired.tracks[1].diagnosticResult = { healthStatus: 'Clean' }
    axios.post.mockResolvedValueOnce({ data: {
      message: 'Perbaikan kustom selesai.',
      session: repaired,
      sessionHealth: {
        health_score: 91.4, session_rating: 'EXCELLENT', rating_label: 'Optimal & Siap Mix',
        total_tracks: 2, clean_tracks: 1, warning_tracks: 1, critical_tracks: 0, estimated_tokens: 0,
      },
    } })
    await control(dialog, 'Terapkan Perbaikan Kustom').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/repair-custom`, {
      customSettings: {
        'track-a': {
          flipPolarity: false, alignDelay: false, fixFakeStereo: false,
          removeDcOffset: false, filterSubRumble: false, gainStaging: true,
        },
        'track-b': {
          flipPolarity: false, alignDelay: false, fixFakeStereo: true,
          removeDcOffset: false, filterSubRumble: false, gainStaging: false,
        },
      },
    })
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toContain('Perbaikan kustom selesai.')
    expect(sessionCard().text()).toContain('Siap Mixing')
    expect(sessionCard().getComponent(HealthScoreGauge).props()).toMatchObject({
      score: 91.4, cleanTracks: 1, warningTracks: 1, estimatedTokens: 0,
    })
    expect(sessionCard().findAllComponents(DiagnosticTrackCard)[0].props('diagnostic')).toMatchObject({
      healthStatus: 'Warning', hasDcOffset: true,
    })
  })

  it('submits Custom Repair defaults that correct phase only on the second microphone', async () => {
    const session = makeAuditedSession()
    session.trackPairs = [{ id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b' }]
    for (const track of session.tracks) {
      track.diagnosticResult = { healthStatus: 'Critical', hasPolarityInvert: true, hasCombFiltering: true }
    }
    await openDashboard([session])
    await control(sessionCard(), 'Kustomisasi Perbaikan').trigger('click')
    const dialog = wrapper.get('[role="dialog"]')
    const checked = (label) => dialog.findAll('label')
      .filter(option => option.text().includes(label))
      .map(option => option.get('input').element.checked)
    expect(checked('Invert Polaritas')).toEqual([false, true])
    expect(checked('Micro-Delay Align')).toEqual([false, true])

    axios.post.mockResolvedValueOnce({ data: { session: { ...session, status: 'REPAIRED' } } })
    await control(dialog, 'Terapkan Perbaikan Kustom').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/repair-custom`, {
      customSettings: {
        'track-a': expect.objectContaining({ flipPolarity: false, alignDelay: false }),
        'track-b': expect.objectContaining({ flipPolarity: true, alignDelay: true }),
      },
    })
  })

  it('opens the A/B folder with keyboard navigation and closes it on return to classification', async () => {
    await openDashboard([makeSession({ status: 'REPAIRED', healthScore: 96 })], engineer, { MultitrackAuditionPanel: true })
    const audit = wrapper.get('#session-tab-studio-1-2')
    const audition = wrapper.get('#session-tab-studio-1-3')
    const classify = wrapper.get('#session-tab-studio-1-1')
    expect(wrapper.findComponent(MultitrackAuditionPanel).exists()).toBe(false)

    await audit.trigger('keydown', { key: 'End' })
    expect(document.activeElement).toBe(audition.element)
    expect(wrapper.getComponent(MultitrackAuditionPanel).props('isOpen')).toBe(true)
    await audition.trigger('keydown', { key: 'ArrowRight' })
    expect(document.activeElement).toBe(classify.element)
    expect(wrapper.getComponent(MultitrackAuditionPanel).props('isOpen')).toBe(false)
    await classify.trigger('keydown', { key: 'ArrowLeft' })
    expect(audition.attributes('aria-selected')).toBe('true')
    await audition.trigger('keydown', { key: 'Home' })
    expect(classify.attributes('aria-selected')).toBe('true')
  })

  it('recovers a failed A/B load, scrubs the waveform, and pauses on exit from the audition tab', async () => {
    const { audioContext, audioSources, drawingContext, drawFrame } = mockAuditionBrowser()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await openDashboard([makeSession({ status: 'REPAIRED', healthScore: 96 })], engineer, { GoniometerVisualizer: true })
    const audioEndpoint = `${sessionApi}/audio-sources`
    axios.get.mockRejectedValueOnce({ response: { data: { error: 'Lisensi audio kedaluwarsa' } } })

    await control(sessionCard(), 'Dengar Perbandingan A/B').trigger('click')
    await flushPromises()
    const panel = sessionCard().getComponent(MultitrackAuditionPanel)
    expect(panel.text()).toContain('Lisensi audio kedaluwarsa')
    apiGet.set(audioEndpoint, { tracks: [
      { id: 'track-a', fileName: 'kick.wav', rawPreviewUrl: '/kick.mp3', repairedPreviewUrl: '/fixed-kick.mp3' },
      { id: 'track-b', fileName: 'overheads.wav', rawAudioUrl: '/overheads.flac' },
    ] })
    await control(panel, 'Coba Muat Ulang').trigger('click')
    await flushPromises()
    expect(axios.get).toHaveBeenCalledWith(audioEndpoint, { params: { _t: expect.any(Number) } })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/kick.mp3', '/fixed-kick.mp3', '/overheads.flac'])
    const masterWaveform = panel.findAllComponents(WaveformPlayerCanvas)
      .find((component) => component.props('variant') === 'master')
    expect(masterWaveform.props('peaks').some((peak) => peak > 0)).toBe(true)
    drawFrame()
    expect(drawingContext.quadraticCurveTo).toHaveBeenCalled()

    const waveform = panel.get('[aria-label="Waveform master pemutar audio multitrack"]')
    const canvas = waveform.get('canvas')
    vi.spyOn(canvas.element, 'getBoundingClientRect').mockReturnValue({ left: 10, width: 320 })
    canvas.element.dispatchEvent(new MouseEvent('pointermove', { clientX: 90 }))
    await nextTick()
    expect(waveform.text()).toContain('0:02.0')
    drawFrame()
    expect(drawingContext.setLineDash).toHaveBeenCalledWith([3, 3])
    canvas.element.dispatchEvent(new MouseEvent('pointerdown', { clientX: 90, button: 0, cancelable: true }))
    await nextTick()
    expect(waveform.attributes('aria-valuenow')).toBe('2')
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 170 }))
    await nextTick()
    expect(waveform.attributes('aria-valuenow')).toBe('4')
    window.dispatchEvent(new MouseEvent('pointerup'))
    await waveform.trigger('keydown', { key: 'ArrowRight' })
    expect(waveform.attributes('aria-valuenow')).toBe('6')
    await waveform.trigger('keydown', { key: 'Home' })
    expect(waveform.attributes('aria-valuenow')).toBe('0')

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }))
    await nextTick()
    expect(audioSources).toHaveLength(4)
    expect(audioSources[0].start).toHaveBeenCalledExactlyOnceWith(0, 0)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }))
    await nextTick()
    expect(panel.findAll('button[aria-pressed="true"]').map((element) => element.text())).toEqual(
      expect.arrayContaining([expect.stringContaining('A: Audio Asli'), 'Mono Check (L+R)']),
    )
    await panel.get('input[title^="Pan:"]').setValue(-0.5)
    expect(panel.get('input[title^="Pan:"]').attributes('title')).toContain('L 50%')
    await panel.get('button[title^="Klik untuk reset Pan"]').trigger('click')
    expect(panel.get('input[title^="Pan:"]').element.value).toBe('0')
    const [kickControls] = panel.findAll('[aria-label="Audio channel controls"]')
    await control(kickControls, 'M').trigger('click')
    expect(control(kickControls, 'M').attributes('aria-pressed')).toBe('true')

    await selectStep(2)
    expect(panel.props('isOpen')).toBe(false)
    expect(audioSources.every((source) => source.stop.mock.calls.length === 1)).toBe(true)
    wrapper.unmount()
    wrapper = undefined
    expect(audioContext.close).toHaveBeenCalledOnce()
  })

  it('plays the new master in mode B after Custom Repair completes without a preview', async () => {
    const { audioContext, audioSources } = mockAuditionBrowser()
    const rawUrl = '/tone.wav'
    const oldPreviewUrl = '/first-repair/preview.mp3'
    const latestMasterUrl = '/custom-repair/FIXED_tone.flac'
    const encoded = new Map([
      [rawUrl, new Float32Array([0.25]).buffer],
      [oldPreviewUrl, new Float32Array([0.5]).buffer],
      [latestMasterUrl, new Float32Array([-0.75]).buffer],
    ])
    fetch.mockImplementation(async (url) => ({ ok: true, arrayBuffer: async () => encoded.get(url) }))
    audioContext.decodeAudioData.mockImplementation(async (bytes) => ({
      duration: 2, sampleRate: 48_000, length: 1, numberOfChannels: 1,
      getChannelData: () => new Float32Array(bytes),
    }))
    const session = makeAuditedSession()
    session.status = 'REPAIRED'
    session.updatedAt = '2026-11-28T10:00:00Z'
    session.tracks = session.tracks.slice(0, 1)
    const track = { ...session.tracks[0], rawAudioUrl: rawUrl }
    const audioEndpoint = `${sessionApi}/audio-sources`
    apiGet.set(audioEndpoint, { tracks: [{ ...track, repairedPreviewUrl: oldPreviewUrl }] })
    await openDashboard([session], engineer, { GoniometerVisualizer: true })
    await control(sessionCard(), 'Dengar Perbandingan A/B').trigger('click')
    await flushPromises()
    const panel = sessionCard().getComponent(MultitrackAuditionPanel)
    const play = () => panel.get('button[title="Putar Semua Trek (Spasi)"]').trigger('click')
    await play()
    expect(audioSources[1].buffer.getChannelData(0)[0]).toBe(0.5)

    await selectStep(2)
    await control(sessionCard(), 'Sesuaikan Ulang').trigger('click')
    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED' } })
    await control(wrapper.get('[role="dialog"]'), 'Terapkan Perbaikan Kustom').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith(`${sessionApi}/repair-custom`, expect.any(Object))
    apiGet.set(audioEndpoint, {
      tracks: [{ ...track, repairedAudioUrl: latestMasterUrl, repairedPreviewUrl: latestMasterUrl }],
    })
    socketListeners.get('session:completed')({
      sessionId: session.id, session: { ...session, updatedAt: '2026-11-28T10:01:00Z' },
    })
    await flushPromises()

    await control(sessionCard(), 'Dengar Perbandingan A/B').trigger('click')
    await control(panel, 'A: Audio Asli').trigger('click')
    await control(panel, 'B: Hasil Perbaikan').trigger('click')
    await play()
    const [rawSource, repairedSource] = audioSources.slice(-2)
    expect(repairedSource.buffer.getChannelData(0)[0]).toBe(-0.75)
    expect(repairedSource.start).toHaveBeenCalledOnce()
    expect(repairedSource.connect.mock.calls[0][0].gain.setValueAtTime).toHaveBeenCalledWith(1, 0)
    expect(rawSource.connect.mock.calls[0][0].gain.setValueAtTime).toHaveBeenCalledWith(0, 0)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([rawUrl, oldPreviewUrl, rawUrl, latestMasterUrl])
  })

  it('downloads repaired ZIP in the selected format and refreshes wallet after a PDF download', async () => {
    await openDashboard([makeSession({ status: 'REPAIRED', healthScore: 96 })])
    const createUrl = vi.fn(() => 'blob:studio-export')
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = revokeUrl
    })
    const downloads = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      downloads.push(this.download)
    })

    await choose(sessionCard(), 'Pilih Format Unduhan ZIP', 'MP3 320 kbps')
    axios.get.mockResolvedValueOnce({
      data: new Blob(['zip']), headers: { 'content-disposition': 'attachment; filename="engineer-mp3.zip"' },
    })
    await control(sessionCard(), 'Unduh Paket ZIP').trigger('click')
    await flushPromises()
    expect(axios.get).toHaveBeenCalledWith(`${sessionApi}/download`, { params: { format: 'mp3_320' }, responseType: 'blob' })
    expect(wrapper.get('[role="status"]').text()).toContain('ZIP) berhasil diunduh')

    apiGet.set('/api/v1/wallet/details', { balance: 10 })
    axios.get.mockResolvedValueOnce({ data: new Blob(['pdf']), headers: {} })
    await control(sessionCard(), 'Unduh Laporan PDF (2 Token)').trigger('click')
    await flushPromises()
    expect(axios.get).toHaveBeenCalledWith(`${sessionApi}/report`, { responseType: 'blob' })
    expect(downloads).toEqual(['engineer-mp3.zip', 'Polaris_Audit_Band___Mix.pdf'])
    expect(createUrl.mock.calls.map(([blob]) => blob.type)).toEqual(['application/zip', 'application/pdf'])
    expect(revokeUrl).toHaveBeenCalledTimes(2)
    expect(useAuthStore(pinia).walletBalance).toBe(10)
  })

  it('resumes polling after a Dashboard reload during repair and downloads the ZIP without submitting repair again', async () => {
    useJobTimers()
    const audited = makeAuditedSession()
    const endpoint = `${sessionApi}/job-status`
    const repaired = { ...audited, status: 'REPAIRED', healthScore: 96 }
    const debit = { amount: -5, type: 'DEDUCTION', referenceId: audited.id }
    await openDashboard([audited])
    axios.post.mockImplementationOnce(async () => {
      apiGet.set('/api/v1/wallet/details', { balance: 7, transactions: [debit] })
      apiGet.set(endpoint, { status: 'PROCESSING', operation: 'REPAIR', progress: 30 })
      return { status: 202, data: { status: 'QUEUED' } }
    })
    await control(sessionCard(), 'Terapkan Perbaikan (5 Token)').trigger('click')
    await flushPromises()

    wrapper.unmount()
    await openDashboard([{ ...audited, status: 'PROCESSING' }])
    expect(sessionCard().text()).toContain('Sedang Diproses')
    expect(control(sessionCard(), 'Terapkan Perbaikan (5 Token)').element.disabled).toBe(true)
    expect(sessionCard().text()).not.toContain('Unduh Paket ZIP')
    expect(axios.get).toHaveBeenCalledWith(endpoint)
    apiGet.set(endpoint, { status: 'COMPLETED', operation: 'REPAIR', session: repaired })
    await vi.advanceTimersByTimeAsync(1500)

    const createUrl = vi.fn(() => 'blob:repaired-zip')
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = vi.fn()
    })
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    axios.get.mockResolvedValueOnce({ data: new Blob(['zip']), headers: {} })
    await control(sessionCard(), 'Unduh Paket ZIP').trigger('click')
    await flushPromises()

    expect(sessionCard().text()).toContain('Siap Mixing')
    expect(axios.get).toHaveBeenCalledWith(`${sessionApi}/download`, { params: { format: 'flac24' }, responseType: 'blob' })
    expect(download).toHaveBeenCalledOnce()
    expect(createUrl.mock.calls[0][0].type).toBe('application/zip')
    expect(axios.post).toHaveBeenCalledExactlyOnceWith(`${sessionApi}/repair-auto`)
    expect(useAuthStore(pinia).walletBalance).toBe(7)
    await vi.advanceTimersByTimeAsync(4500)
    expect(axios.get.mock.calls.filter(([url]) => url === endpoint)).toHaveLength(2)
  })

  it('restores repair controls and refreshes the balance when a job fails after reload', async () => {
    useJobTimers()
    const audited = makeAuditedSession()
    apiGet.set('/api/v1/wallet/details', { balance: 7 })
    await openDashboard([{ ...audited, status: 'PROCESSING' }])
    expect(control(sessionCard(), 'Terapkan Perbaikan (5 Token)').element.disabled).toBe(true)

    apiGet.set(`${sessionApi}/job-status`, { status: 'FAILED', operation: 'REPAIR', error: 'Perbaikan audio terhenti' })
    apiGet.set('/api/v1/sessions', { sessions: [audited] })
    apiGet.set('/api/v1/wallet/details', { balance: 12 })
    await vi.advanceTimersByTimeAsync(1500)

    expect(wrapper.get('[role="status"]').text()).toContain('Perbaikan audio terhenti')
    expect(control(sessionCard(), 'Terapkan Perbaikan (5 Token)').element.disabled).toBe(false)
    expect(useAuthStore(pinia).walletBalance).toBe(12)
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('lets the owner recover ZIP masters with Auto Repair from a repaired session', async () => {
    const repaired = makeSession({ status: 'REPAIRED', healthScore: 96 })
    await openDashboard([repaired])
    const missingMaster = 'Berkas hasil perbaikan tidak tersedia. Pilih Pulihkan Hasil Repair.'
    axios.get.mockRejectedValueOnce({ response: { status: 409, data: { error: missingMaster } } })
    await control(sessionCard(), 'Unduh Paket ZIP').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain(missingMaster)

    axios.post.mockResolvedValueOnce({ status: 202, data: { status: 'QUEUED', tokensCharged: 0 } })
    await control(sessionCard(), 'Pulihkan Hasil Repair').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledWith(`${sessionApi}/repair-auto`)
    expect(control(sessionCard(), 'Memulihkan hasil repair...').element.disabled).toBe(true)
    expect(control(sessionCard(), 'Unduh Paket ZIP').element.disabled).toBe(true)

    socketListeners.get('session:completed')({ sessionId: repaired.id, session: repaired })
    await flushPromises()
    expect(control(sessionCard(), 'Unduh Paket ZIP').element.disabled).toBe(false)
  })

  it('keeps the workspace usable when guest bootstrap, wallet, and session data are unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    axios.post.mockRejectedValueOnce(new Error('Guest service unavailable'))
    axios.get.mockRejectedValueOnce(new Error('Wallet offline'))
    axios.get.mockRejectedValueOnce(new Error('Session list offline'))
    const dashboard = await openDashboard([], null)
    expect(dashboard.get('[role="alert"]').text()).toContain('Gagal memuat sesi multitrack')
    expect(dashboard.text()).not.toContain('Belum ada sesi multitrack')
    expect(io).not.toHaveBeenCalled()
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'Guest initialization failed', 'Wallet not loaded', 'Sessions not loaded',
    ])

    await control(dashboard, 'Segarkan').trigger('click')
    await flushPromises()
    expect(dashboard.find('[role="alert"]').exists()).toBe(false)
    expect(dashboard.text()).toContain('Belum ada sesi multitrack')
  })

  it('shows an integrity error for guests and offers registration after a token shortfall', async () => {
    const guest = { id: 'guest-1', isGuest: true }
    await openDashboard([makeSession()], guest)
    axios.post.mockRejectedValueOnce(new Error('offline'))
    await control(sessionCard(), 'Verifikasi Integritas').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal memverifikasi sinkronisasi sesi')

    axios.post.mockRejectedValueOnce({ response: { status: 402, data: {} } })
    await control(sessionCard(), 'Verifikasi Integritas').trigger('click')
    await flushPromises()
    const dialog = wrapper.get('[role="dialog"]')
    await control(dialog, 'Daftar Akun Gratis').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/register')
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })

  it('falls back to polling when Socket.IO cannot connect and times out a stalled classification', async () => {
    useJobTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    io.mockImplementation(() => { throw new Error('Socket transport unavailable') })
    await openDashboard()
    axios.post.mockResolvedValueOnce({ data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    const endpoint = `${sessionApi}/job-status`
    apiGet.set(endpoint, null)
    await vi.advanceTimersByTimeAsync(1500)
    expect(control(sessionCard(), 'Menganalisis Audio (10%)...').element.disabled).toBe(true)
    apiGet.set(endpoint, {})
    await vi.advanceTimersByTimeAsync(1500)
    expect(control(sessionCard(), 'Menganalisis Audio...').element.disabled).toBe(true)
    expect(warn).toHaveBeenCalledWith('Socket.IO Studio listener fallback ke polling:', 'Socket transport unavailable')
    await vi.advanceTimersByTimeAsync(297000)
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal menjalankan klasifikasi AI')
    expect(control(sessionCard(), 'Mulai Deteksi AI Sekarang').element.disabled).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('ignores malformed socket events and refreshes the list after classification without a session payload', async () => {
    useJobTimers()
    await openDashboard()
    axios.post.mockResolvedValueOnce({ data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    for (const event of ['session:progress', 'session:completed', 'session:failed']) {
      socketListeners.get(event)({})
    }
    expect(control(sessionCard(), 'Menganalisis Audio (10%)...').element.disabled).toBe(true)
    socketListeners.get('session:progress')({
      sessionId: 'studio-1', operation: 'CLASSIFY', status: 'PROCESSING', step: 'MATCH', message: 'Pairing',
    })
    await nextTick()
    expect(sessionCard().text()).toContain('Pairing')
    apiGet.set('/api/v1/sessions', { sessions: [makeClassifiedSession()] })
    socketListeners.get('session:completed')({ sessionId: 'studio-1', operation: 'CLASSIFY', message: 'Matched' })
    await flushPromises()
    expect(sessionCard().text()).toContain('Drums: Kick')
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(2)
  })

  it('reports label, unpair, and finalize failures and preserves editable classification', async () => {
    const session = makeClassifiedSession()
    session.trackPairs = [{ id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM' }]
    await openDashboard([session])
    const [kick] = sessionCard().findAllComponents(TrackClassificationCard)
    await control(kick, 'Ubah').trigger('click')
    await choose(kick, 'Pilih kategori instrumen', 'Drums: Toms')
    axios.patch.mockRejectedValueOnce(new Error('offline'))
    await control(kick, 'Simpan').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal memperbarui label trek')
    expect(kick.text()).toContain('Drums: Kick')

    axios.delete.mockRejectedValueOnce(new Error('offline'))
    await kick.get('[aria-label="Lepas Pasangan (Unpair)"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal melepas pasangan trek')
    expect(kick.text()).toContain('Dipasangkan: overheads.wav')

    axios.post.mockRejectedValueOnce(new Error('offline'))
    await control(sessionCard(), 'Konfirmasi & Lanjut ke Audit Fasa').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal mengonfirmasi klasifikasi')
    expect(wrapper.get('#session-tab-studio-1-1').attributes('aria-selected')).toBe('true')
  })

  it('starts automatic repair asynchronously and reloads the audit when the job omits a session', async () => {
    useJobTimers()
    await openDashboard([makeAuditedSession()])
    const tracksDiagnostics = [
      { trackId: 'track-a', healthStatus: 'Critical', hasClipping: true, hasCombFiltering: true },
    ]
    axios.post.mockResolvedValueOnce({ data: { tracksDiagnostics, session: makeAuditedSession() } })
    await control(sessionCard(), 'Pindai Ulang').trigger('click')
    await flushPromises()
    axios.post.mockResolvedValueOnce({ data: { status: 'QUEUED' } })
    await control(sessionCard(), 'Terapkan Perbaikan (5 Token)').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith(`${sessionApi}/repair-auto`)
    expect(sessionCard().text()).toContain('Menyiapkan antrean perbaikan audio DSP')
    apiGet.set('/api/v1/sessions', { sessions: [makeSession({ status: 'REPAIRED', healthScore: 84 })] })
    socketListeners.get('session:completed')({ sessionId: 'studio-1', sessionHealth: { health_score: 84 } })
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Perbaikan otomatis DSP audio berhasil')
    expect(sessionCard().text()).toContain('Siap Mixing')
    expect(sessionCard().getComponent(HealthScoreGauge).props('rating')).toBe('WARNING')
  })

  it('handles unrelated socket completions and failed job payloads without a message', async () => {
    useJobTimers()
    await openDashboard()
    socketListeners.get('session:completed')({ sessionId: 'other' })
    socketListeners.get('session:failed')({ sessionId: 'other' })
    axios.post.mockResolvedValueOnce({ status: 202 })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    socketListeners.get('session:progress')({ sessionId: 'studio-1', progress: 30 })
    await nextTick()
    expect(control(sessionCard(), 'Menganalisis Audio (30%)...').element.disabled).toBe(true)
    socketListeners.get('session:failed')({ sessionId: 'studio-1', message: 'Worker stopped' })
    await flushPromises()
    expect(control(sessionCard(), 'Mulai Deteksi AI Sekarang').element.disabled).toBe(false)

    axios.post.mockResolvedValueOnce({ status: 202 })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    apiGet.set(`${sessionApi}/job-status`, { status: 'FAILED' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal menjalankan klasifikasi AI')
    expect(control(sessionCard(), 'Mulai Deteksi AI Sekarang').element.disabled).toBe(false)
  })

  it('retains edited labels when the response omits them and refreshes a pair without a response body', async () => {
    const session = makeClassifiedSession()
    delete session.trackPairs
    await openDashboard([session])
    const [kick] = sessionCard().findAllComponents(TrackClassificationCard)
    await control(kick, 'Ubah').trigger('click')
    await choose(kick, 'Pilih kategori instrumen', 'Drums: Toms')
    axios.patch.mockResolvedValueOnce({ data: {} })
    await control(kick, 'Simpan').trigger('click')
    await flushPromises()
    expect(kick.text()).toContain('Drums: Toms')

    const selectTracks = async () => {
      await choose(sessionCard(), 'Pilih Trek Pertama (A)', 'kick.wav')
      await choose(sessionCard(), 'Pilih Trek Kedua (B)', 'overheads.wav')
    }
    await selectTracks()
    const addPair = control(sessionCard(), 'Hubungkan')
    axios.post.mockRejectedValueOnce(new Error('offline'))
    await addPair.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal membuat pasangan trek')
    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Trek telah dipasangkan' } } })
    await addPair.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Trek telah dipasangkan')

    const pair = { id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM' }
    axios.post.mockResolvedValueOnce({ data: {} })
    apiGet.set('/api/v1/sessions', { sessions: [{ ...session, trackPairs: [pair] }] })
    await addPair.trigger('click')
    await flushPromises()
    expect(kick.text()).toContain('Dipasangkan: overheads.wav')
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(2)
  })

  it('renders sparse and repaired session summaries using fallback metadata', async () => {
    const sessions = [
      makeSession({ id: 'sparse', title: 'Sparse', tracks: undefined, healthScore: 93, estimatedTokens: undefined }),
      makeSession({ id: 'crit', status: 'REPAIRED', healthScore: 64 }),
      { ...makeAuditedSession(), id: 'default', status: 'REPAIRED', healthScore: null },
    ]
    await openDashboard(sessions)
    const sparse = wrapper.get('#session-card-sparse')
    expect(sparse.text()).toContain('0 Stem')
    expect(sparse.text()).toContain('Audit 93/100')
    expect(sparse.getComponent(HealthScoreGauge).props('score')).toBe(93)
    expect(wrapper.get('#session-card-crit').getComponent(HealthScoreGauge).props('rating')).toBe('CRITICAL')
    const defaults = wrapper.get('#session-card-default')
    await defaults.get('#session-tab-default-2').trigger('click')
    expect(defaults.getComponent(HealthScoreGauge).props('score')).toBeNull()
    expect(defaults.getComponent(HealthScoreGauge).text()).toContain('Skor belum tersedia')
  })

  it('moves to neighboring tabs and ignores keys outside the tab navigation controls', async () => {
    await openDashboard([makeSession()], engineer, { MultitrackAuditionPanel: true })
    const classify = wrapper.get('#session-tab-studio-1-1')
    const audit = wrapper.get('#session-tab-studio-1-2')
    await classify.trigger('keydown', { key: 'Escape' })
    expect(classify.attributes('aria-selected')).toBe('true')
    await classify.trigger('keydown', { key: 'ArrowRight' })
    expect(audit.attributes('aria-selected')).toBe('true')
    await audit.trigger('keydown', { key: 'ArrowLeft' })
    expect(classify.attributes('aria-selected')).toBe('true')
  })

  it('handles export filenames supplied by the server, absent titles, and an invalid error body', async () => {
    await openDashboard([makeSession({ status: 'REPAIRED', title: '', healthScore: 96 })])
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:export')
      static revokeObjectURL = vi.fn()
    })
    const filenames = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { filenames.push(this.download) })
    for (const [button, disposition] of [
      ['Unduh Paket ZIP', 'attachment; filename='],
      ['Unduh Laporan PDF (2 Token)', 'attachment; filename="Audit.pdf"'],
      ['Unduh Laporan PDF (2 Token)', 'attachment'],
      ['Unduh Laporan PDF (2 Token)', 'attachment; filename='],
    ]) {
      axios.get.mockResolvedValueOnce({ data: new Blob(['export']), headers: { 'content-disposition': disposition } })
      await control(sessionCard(), button).trigger('click')
      await flushPromises()
    }
    expect(filenames).toEqual(['Polaris_Session_Session_Repaired.zip', 'Audit.pdf', 'Polaris_Audit_Session.pdf', 'Polaris_Audit_Session.pdf'])

    const response = new Blob(['{}'], { type: 'application/json' })
    // jsdom's Blob omits the browser's text method.
    response.text = async () => '{}'
    axios.get.mockRejectedValueOnce({ response: { status: 503, data: response } })
    await control(sessionCard(), 'Unduh Paket ZIP').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Gagal mengunduh berkas ZIP hasil perbaikan')
  })

  it('closes upload and repeat repair dialogs without mutating a repaired session', async () => {
    await openDashboard([makeSession({ status: 'REPAIRED', healthScore: 93, tracks: undefined })])
    await control(wrapper, 'Unggah Sesi Baru').trigger('click')
    wrapper.getComponent(UploadSessionModal).vm.$emit('close')
    await nextTick()
    expect(wrapper.findComponent(UploadSessionModal).exists()).toBe(false)

    const card = sessionCard()
    expect(card.getComponent(HealthScoreGauge).props('totalTracks')).toBe(0)
    await card.get('h3').trigger('click')
    expect(card.find('[role="tabpanel"]').exists()).toBe(false)
    await card.get('h3').trigger('click')
    await control(card, 'Sesuaikan Ulang').trigger('click')
    expect(wrapper.get('[role="dialog"]').findAll('input')).toHaveLength(0)
    await control(wrapper.get('[role="dialog"]'), 'Batal').trigger('click')
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(card.text()).toContain('Siap Mixing')
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('restores the default export format when the select clears its value', async () => {
    await openDashboard([makeSession({ status: 'REPAIRED', healthScore: 93 })])
    const card = sessionCard()
    await choose(card, 'Pilih Format Unduhan ZIP', 'MP3 320 kbps')
    const select = card.findAllComponents(RetroSelect)
      .find((item) => item.props('ariaLabel') === 'Pilih Format Unduhan ZIP')
    expect(select.props('modelValue')).toBe('mp3_320')
    select.vm.$emit('update:modelValue', '')
    await nextTick()
    expect(select.props('modelValue')).toBe('flac24')
    expect(select.text()).toContain('FLAC 24-bit')
  })

  it('accepts an immediate classification result and skips overlapping status polls', async () => {
    useJobTimers()
    await openDashboard()
    axios.post.mockResolvedValueOnce({ data: { session: makeClassifiedSession() } })
    await control(sessionCard(), 'Mulai Deteksi AI Sekarang').trigger('click')
    await flushPromises()
    expect(sessionCard().text()).toContain('Drums: Kick')
    expect(axios.get).not.toHaveBeenCalledWith(`${sessionApi}/job-status`)

    await selectStep(2)
    axios.post.mockResolvedValueOnce({ status: 202 })
    await control(sessionCard(), 'Jalankan Audit DSP Sekarang').trigger('click')
    await flushPromises()
    let finishStatus
    const pendingStatus = new Promise((resolve) => { finishStatus = resolve })
    const endpoint = `${sessionApi}/job-status`
    const statusCalls = () => axios.get.mock.calls.filter(([url]) => url === endpoint)
    axios.get.mockReturnValueOnce(pendingStatus)
    await vi.advanceTimersByTimeAsync(4500)
    expect(statusCalls()).toHaveLength(1)
    finishStatus({ data: { status: 'COMPLETED', session: makeAuditedSession() } })
    await flushPromises()
    expect(sessionCard().getComponent(HealthScoreGauge).props('score')).toBe(62)
    await vi.advanceTimersByTimeAsync(3000)
    expect(statusCalls()).toHaveLength(1)
  })

  it('adds a first pair to a session without pair metadata and ignores a pair without an ID', async () => {
    const mix = makeClassifiedSession()
    delete mix.trackPairs
    await openDashboard([mix])
    const card = sessionCard()
    const [kick] = card.findAllComponents(TrackClassificationCard)
    kick.vm.$emit('unpair', undefined)
    expect(axios.delete).not.toHaveBeenCalled()
    await choose(card, 'Pilih Trek Pertama (A)', 'kick.wav')
    await choose(card, 'Pilih Trek Kedua (B)', 'overheads.wav')
    axios.post.mockResolvedValueOnce({ data: {
      pair: { id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM' },
    } })
    await control(card, 'Hubungkan').trigger('click')
    await flushPromises()
    expect(kick.text()).toContain('Dipasangkan: overheads.wav')
    expect(card.text()).toContain('1 Pasangan Terdeteksi')
  })

  it.each(['label', 'pair', 'finalization'])('refreshes when an in-flight %s result refers to data removed during a list refresh', async (operation) => {
    const mix = makeClassifiedSession()
    mix.trackPairs = [{ id: 'pair-1', trackAId: 'track-a', trackBId: 'track-b', pairType: 'DRUM_TOP_BOTTOM' }]
    await openDashboard([mix])
    let finish
    const pending = new Promise((resolve) => { finish = resolve })
    const [kick] = sessionCard().findAllComponents(TrackClassificationCard)

    if (operation === 'label') {
      axios.patch.mockReturnValueOnce(pending)
      await control(kick, 'Ubah').trigger('click')
      await choose(kick, 'Pilih kategori instrumen', 'Drums: Toms')
      await control(kick, 'Simpan').trigger('click')
    } else if (operation === 'pair') {
      axios.delete.mockReturnValueOnce(pending)
      await kick.get('[aria-label="Lepas Pasangan (Unpair)"]').trigger('click')
    } else {
      axios.post.mockReturnValueOnce(pending)
      await control(sessionCard(), 'Konfirmasi & Lanjut ke Audit Fasa').trigger('click')
    }

    apiGet.set('/api/v1/sessions', { sessions: [] })
    await control(wrapper, 'Segarkan').trigger('click')
    await flushPromises()
    expect(wrapper.find('#session-card-studio-1').exists()).toBe(false)
    apiGet.set('/api/v1/sessions', { sessions: [makeClassifiedSession()] })
    finish({ data: {} })
    await flushPromises()
    expect(wrapper.find('#session-card-studio-1').exists()).toBe(true)
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(3)
    expect(axios.post).not.toHaveBeenCalledWith(`${sessionApi}/diagnose`)
  })

  it('completes a queued custom repair without track metadata and refreshes the audit summary', async () => {
    useJobTimers()
    const session = makeSession({ healthScore: 80, tracks: undefined })
    await openDashboard([session])
    axios.post.mockResolvedValueOnce({ data: { session } })
    await control(sessionCard(), 'Pindai Ulang').trigger('click')
    await flushPromises()
    await control(sessionCard(), 'Kustomisasi Perbaikan').trigger('click')
    axios.post.mockResolvedValueOnce({ status: 202 })
    await control(wrapper.get('[role="dialog"]'), 'Terapkan Perbaikan Kustom').trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith(`${sessionApi}/repair-custom`, { customSettings: {} })
    socketListeners.get('session:completed')({ sessionId: 'studio-1' })
    await flushPromises()
    const gauge = sessionCard().getComponent(HealthScoreGauge)
    expect(gauge.props('score')).toBe(80)
    expect(gauge.props('totalTracks')).toBe(0)
    expect(wrapper.get('[role="status"]').text()).toContain('Perbaikan kustom DSP audio berhasil')
  })

  it('keeps the sparse-session repair controls functional when the source disappears during automatic repair', async () => {
    await openDashboard([makeSession({ healthScore: 74, tracks: undefined })])
    let finish
    axios.post.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await control(sessionCard(), 'Terapkan Perbaikan (5 Token)').trigger('click')
    expect(axios.post).toHaveBeenCalledWith(`${sessionApi}/repair-auto`)
    apiGet.set('/api/v1/sessions', { sessions: [] })
    await control(wrapper, 'Segarkan').trigger('click')
    await flushPromises()
    expect(wrapper.find('#session-card-studio-1').exists()).toBe(false)

    finish({ data: { message: 'Worker finished the repair' } })
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Worker finished the repair')
    expect(wrapper.find('#session-card-studio-1').exists()).toBe(false)
    expect(axios.get.mock.calls.filter(([url]) => url === '/api/v1/sessions')).toHaveLength(3)
  })

  it('prefills no repair operations on a track without diagnostics, even if another track was audited', async () => {
    const mix = makeAuditedSession()
    mix.healthScore = null
    delete mix.tracks[1].diagnosticResult
    await openDashboard([mix])
    expect(sessionCard().getComponent(HealthScoreGauge).props('score')).toBeNull()
    expect(sessionCard().text()).toContain('Skor belum tersedia')
    await control(sessionCard(), 'Kustomisasi Perbaikan').trigger('click')
    const dialog = wrapper.get('[role="dialog"]')
    const overheads = dialog.findAll('.retro-telemetry-plate')
      .find((group) => group.element.firstElementChild?.firstElementChild?.textContent === 'overheads.wav')
    expect(overheads).toBeDefined()
    expect(overheads.findAll('input').map((input) => input.element.checked)).toEqual(Array(6).fill(false))
  })

  it('rejects an incomplete pair at the handler without sending an API request', async () => {
    await openDashboard([makeClassifiedSession()])
    await choose(sessionCard(), 'Pilih Trek Pertama (A)', 'kick.wav')
    expect(control(sessionCard(), 'Hubungkan').element.disabled).toBe(true)
    await wrapper.vm.handleCreatePair('studio-1')
    await nextTick()
    const notice = wrapper.get('[role="status"]')
    expect(notice.text()).toContain('Pilih kedua trek audio yang ingin dihubungkan')
    expect(notice.get('svg').classes()).toContain('text-[#20afff]')
    expect(axios.post).not.toHaveBeenCalled()
  })
})
