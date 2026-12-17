import { flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WaveformSplitterCanvas from '../src/components/audio/WaveformSplitterCanvas.vue'
import AssetSplitterTab from '../src/components/workbench/AssetSplitterTab.vue'
import StemSeparatorTab from '../src/components/workbench/StemSeparatorTab.vue'
import { useAuthStore } from '../src/stores/auth.js'
import { useWorkbenchStore } from '../src/stores/workbench.js'
import AudioWorkbenchView from '../src/views/AudioWorkbenchView.vue'

function audioBuffer(bursts = [], duration = 2) {
  const sampleRate = 1000
  const samples = new Float32Array(duration * sampleRate)
  for (const [start, end] of bursts) {
    samples.fill(0.5, start * sampleRate, end * sampleRate)
  }
  return {
    duration,
    length: samples.length,
    numberOfChannels: 1,
    sampleRate,
    getChannelData: () => samples,
  }
}

function audioFile(name = 'drum loop.wav') {
  return Object.assign(new File(['fixture'], name, { type: 'audio/wav' }), {
    arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)),
  })
}

function button(wrapper, label) {
  const control = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(control, `Button '${label}'`).toBeDefined()
  return control
}

async function selectFile(wrapper, file) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
  await input.trigger('change')
}

const stems = [
  { name: 'drums', storageKey: 'drums.flac', previewAudioUrl: '/drums-preview.mp3', durationSec: 2 },
  { name: 'bass', storageKey: 'bass.flac', audioUrl: '/bass.flac', durationSec: 2 },
]

let pinia
let store
let router
let wrapper
let context
let sources
let gains

beforeEach(async () => {
  localStorage.clear()
  pinia = createPinia()
  store = useWorkbenchStore(pinia)
  const routeComponent = { template: '<div />' }
  router = createRouter({
    history: createMemoryHistory(),
    routes: ['/workbench', '/dashboard', '/billing'].map((path) => ({ path, component: routeComponent })),
  })
  await router.push('/workbench')

  sources = []
  gains = []
  context = {
    state: 'running',
    currentTime: 10,
    destination: {},
    decodeAudioData: vi.fn().mockResolvedValue(audioBuffer()),
    resume: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    createGain() {
      const gain = {
        connect: vi.fn(),
        disconnect: vi.fn(),
        gain: {
          value: 0,
          cancelScheduledValues: vi.fn(),
          setTargetAtTime: vi.fn(),
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn(),
        },
      }
      gains.push(gain)
      return gain
    },
    createBufferSource() {
      const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
      sources.push(source)
      return source
    },
  }
  vi.stubGlobal('AudioContext', function AudioContext() { return context })
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }))
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:workbench-audio' }
    static revokeObjectURL() {}
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  store.reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function mountWorkbench(component, stubs = {}) {
  wrapper = mount(component, {
    attachTo: document.body,
    global: { plugins: [pinia, router], stubs },
  })
  return wrapper
}

function setCompletedJob() {
  store.job = { jobId: 'job-1', fileName: 'band.wav', status: 'COMPLETED', stems }
}

describe('Audio Workbench view', () => {
  it('honors the route tab, resumes the job, and supports keyboard navigation', async () => {
    const auth = useAuthStore(pinia)
    auth.setAuth({ id: 'engineer-1' }, 'test-session', 7)
    const fetchMe = vi.spyOn(auth, 'fetchMe').mockResolvedValue(undefined)
    const pollJob = vi.spyOn(store, 'pollJob').mockImplementation(() => {})
    const stopPolling = vi.spyOn(store, 'stopPolling')
    const stopPlayback = vi.fn()
    const tab = { template: '<div />', methods: { stopPlayback } }
    store.job = { jobId: 'job-1', ownerId: auth.user.id, status: 'PROCESSING' }
    await router.push('/workbench?tab=splitter')

    const view = mountWorkbench(AudioWorkbenchView, { AppNavbar: true, StemSeparatorTab: tab, AssetSplitterTab: tab })
    await flushPromises()

    const splitter = view.get('#workbench-tab-splitter')
    const separator = view.get('#workbench-tab-separator')
    expect(splitter.attributes('aria-selected')).toBe('true')
    expect(fetchMe).toHaveBeenCalledOnce()
    expect(pollJob).toHaveBeenCalledWith('job-1')

    await splitter.trigger('keydown', { key: 'ArrowRight' })
    expect(separator.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(separator.element)
    expect(stopPlayback).toHaveBeenCalledTimes(2)

    await separator.trigger('keydown', { key: 'End' })
    expect(splitter.attributes('aria-selected')).toBe('true')
    await splitter.trigger('keydown', { key: 'Home' })
    expect(separator.attributes('aria-selected')).toBe('true')
    await separator.trigger('keydown', { key: 'ArrowLeft' })
    expect(splitter.attributes('aria-selected')).toBe('true')

    const playbackStops = stopPlayback.mock.calls.length
    await splitter.trigger('keydown', { key: 'Escape' })
    await splitter.trigger('click')
    expect(splitter.attributes('aria-selected')).toBe('true')
    expect(stopPlayback).toHaveBeenCalledTimes(playbackStops)
    await separator.trigger('click')
    expect(separator.attributes('aria-selected')).toBe('true')
    expect(stopPlayback).toHaveBeenCalledTimes(playbackStops + 2)

    view.unmount()
    wrapper = undefined
    expect(stopPolling).toHaveBeenCalledOnce()
  })

  it('initializes a guest and links to billing only for an insufficient-token error', async () => {
    const guest = { id: 'guest-1', isGuest: true }
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { user: guest, token: 'test-guest', wallet: { balance: 3 } } })
    const view = mountWorkbench(AudioWorkbenchView, { AppNavbar: true, StemSeparatorTab: true, AssetSplitterTab: true })
    await flushPromises()

    expect(axios.post).toHaveBeenCalledWith('/api/v1/auth/guest-session')
    expect(useAuthStore(pinia).user).toMatchObject(guest)
    expect(useAuthStore(pinia).walletBalance).toBe(3)

    store.$patch({ error: 'Saldo tidak cukup', errorStatus: 402 })
    await nextTick()
    const alert = view.get('[role="alert"]')
    expect(alert.text()).toContain('Saldo tidak cukup')
    expect(alert.get('a').attributes('href')).toBe('/billing')
    await alert.get('[aria-label="Tutup pesan kesalahan"]').trigger('click')
    expect(view.find('[role="alert"]').exists()).toBe(false)

    store.$patch({ error: 'Jaringan tidak tersedia', errorStatus: 503 })
    await nextTick()
    expect(view.get('[role="alert"]').find('a').exists()).toBe(false)
  })

  it('keeps the tools accessible when guest initialization fails', async () => {
    const failure = new Error('Guest service unavailable')
    vi.spyOn(axios, 'post').mockRejectedValue(failure)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const view = mountWorkbench(AudioWorkbenchView, { AppNavbar: true, StemSeparatorTab: true, AssetSplitterTab: true })
    await flushPromises()

    expect(warn).toHaveBeenCalledWith('Guest initialization failed', failure)
    expect(useAuthStore(pinia).isAuthenticated).toBe(false)
    expect(view.get('#workbench-tab-separator').attributes('aria-selected')).toBe('true')
    await view.get('#workbench-tab-splitter').trigger('click')
    expect(view.get('#workbench-tab-splitter').attributes('aria-selected')).toBe('true')
  })
})

describe('Stem Separator', () => {
  it('validates uploads, handles dropping and clearing, and reflects queue progress', async () => {
    const start = vi.spyOn(store, 'startSeparation').mockResolvedValue(undefined)
    const view = mountWorkbench(StemSeparatorTab)
    const input = view.get('input[type="file"]')
    await input.trigger('dragover')
    expect(input.element.parentElement.className).toContain('border-[#20afff]')
    await input.trigger('dragleave')
    expect(input.element.parentElement.className).not.toContain('border-[#20afff]')
    await input.trigger('change')
    await input.trigger('drop')
    expect(view.find('[role="alert"]').exists()).toBe(false)

    await selectFile(view, audioFile('notes.txt'))
    expect(view.get('[role="alert"]').text()).toContain('Format berkas tidak didukung')
    await selectFile(view, new File(['audio'], ''))
    expect(view.get('[role="alert"]').text()).toContain('Format berkas tidak didukung')
    await selectFile(view, new File([], 'empty.flac'))
    expect(view.get('[role="alert"]').text()).toContain('0 byte')
    const largeFile = audioFile('large.wav')
    Object.defineProperty(largeFile, 'size', { value: 100 * 1024 * 1024 + 1 })
    await selectFile(view, largeFile)
    expect(view.get('[role="alert"]').text()).toContain('100 MB')
    expect(start).not.toHaveBeenCalled()

    const file = audioFile('drums.WAV')
    await view.get('input[type="file"]').trigger('drop', { dataTransfer: { files: [file] } })
    expect(view.text()).toContain('drums.WAV')
    await view.get('[aria-label="Hapus pilihan berkas"]').trigger('click')
    expect(view.text()).not.toContain('drums.WAV')
    store.isUploading = true
    await nextTick()
    expect(button(view, 'Mengunggah Audio...').element.disabled).toBe(true)
    store.isUploading = false
    await nextTick()
    await selectFile(view, file)
    await button(view, 'Mulai Pemisahan Stem (5 Token)').trigger('click')
    expect(start).toHaveBeenCalledExactlyOnceWith(file)

    store.$patch({ isUploading: true, uploadProgress: 42 })
    await nextTick()
    expect(button(view, 'Mengunggah Audio (42%)...').element.disabled).toBe(true)
    expect(view.get('input[type="file"]').element.disabled).toBe(true)

    store.$patch({ isUploading: false, job: { jobId: 'job-1', status: 'QUEUED', fileName: 'drums.WAV' } })
    await nextTick()
    expect(view.get('[aria-live="polite"]').text()).toContain('Dalam Antrean')
    store.job = { status: 'PROCESSING', stepMessage: 'Memisahkan vokal', progress: 125 }
    await nextTick()
    expect(view.get('[aria-live="polite"]').text()).toContain('Memisahkan vokal')
    expect(view.get('[aria-live="polite"]').text()).toContain('100%')
  })

  it('plays both stems together, applies solo and mute live, and releases playback nodes', async () => {
    setCompletedJob()
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/drums-preview.mp3', '/bass.flac'])
    await button(view, 'Putar Semua').trigger('click')
    expect(sources).toHaveLength(2)
    expect(sources[0].start).toHaveBeenCalledWith(10, 0)
    expect(sources[1].start).toHaveBeenCalledWith(10, 0)

    const [drums, bass] = view.findAll('article')
    await button(drums, 'Solo').trigger('click')
    expect(button(drums, 'Solo').attributes('aria-pressed')).toBe('true')
    expect(gains[1].gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 10, 0.01)
    expect(gains[2].gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 10, 0.01)
    await button(drums, 'Mute').trigger('click')
    expect(gains[1].gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 10, 0.01)
    await button(drums, 'Solo').trigger('click')
    expect(gains[2].gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 10, 0.01)
    expect(button(bass, 'Mute').attributes('aria-pressed')).toBe('false')

    await view.get('[aria-label="Scrubber waktu pratinjau multitrack"]').setValue(1)
    expect(sources[0].disconnect).toHaveBeenCalledOnce()
    expect(sources[2].start).toHaveBeenCalledWith(10, 1)
    await button(view, 'Jeda').trigger('click')
    expect(sources[2].stop).toHaveBeenCalledOnce()
    await button(view, 'Putar Semua').trigger('click')
    expect(sources[4].start).toHaveBeenCalledWith(10, 1)
    await view.get('[aria-label="Hentikan pemutaran"]').trigger('click')
    expect(view.get('input[type="range"]').element.value).toBe('0')

    view.unmount()
    wrapper = undefined
    expect(gains[0].disconnect).toHaveBeenCalledOnce()
    expect(context.close).toHaveBeenCalledOnce()
  })

  it('retries a failed preview and delegates download, splitter handoff, and Studio navigation', async () => {
    setCompletedJob()
    fetch.mockResolvedValueOnce({ ok: false, status: 404 })
    const downloadStem = vi.spyOn(store, 'downloadStem').mockResolvedValue(undefined)
    const downloadZip = vi.spyOn(store, 'downloadZip').mockResolvedValue(undefined)
    const sendToStudio = vi.spyOn(store, 'sendToStudio').mockResolvedValue(undefined)
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain('HTTP 404')
    expect(button(view, 'Putar Semua').element.disabled).toBe(true)
    await button(view, 'Muat Ulang').trigger('click')
    await flushPromises()
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(button(view, 'Putar Semua').element.disabled).toBe(false)

    await view.get('[aria-label="Pilih format unduhan"]').trigger('click')
    const format = view.findAll('[role="option"]').find((option) => option.text() === 'FLAC 24-bit')
    expect(format).toBeDefined()
    await format.trigger('click')
    expect(store.downloadFormat).toBe('flac24')

    const drums = view.findAll('article')[0]
    await button(drums, 'Unduh').trigger('click')
    expect(downloadStem).toHaveBeenCalledExactlyOnceWith('drums', 'flac24')
    await button(view, 'Unduh Semua Stem (ZIP)').trigger('click')
    expect(downloadZip).toHaveBeenCalledOnce()
    await button(drums, 'Pecah di Splitter').trigger('click')
    expect(store.activeTab).toBe('splitter')
    expect(store.splitterSource).toMatchObject({ jobId: 'job-1', stemName: 'drums', rawUrl: '/drums-preview.mp3' })
    await button(view, 'Kirim ke Studio Workspace').trigger('click')
    await flushPromises()
    expect(sendToStudio).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.path).toBe('/dashboard')
  })

  it('skips missing and shorter streams on seek, advances time, and stops at the longest stem', async () => {
    setCompletedJob()
    store.job.stems = [...stems, { name: 'percussion', label: 'Aux Percussion', storageKey: 'percussion.flac' }]
    context.decodeAudioData.mockResolvedValueOnce(audioBuffer([], 0.5)).mockResolvedValueOnce(audioBuffer([], 2))
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()
    const percussion = view.findAll('article')[2]
    expect(percussion.get('h3').text()).toBe('percussion')
    expect(percussion.text()).toContain('Aux Percussion')
    expect(percussion.text()).toContain('0.00 dtk')
    expect(fetch).toHaveBeenCalledTimes(2)

    const seek = view.get('[aria-label="Scrubber waktu pratinjau multitrack"]')
    await seek.setValue(0.75)
    await button(view, 'Putar Semua').trigger('click')
    expect(sources).toHaveLength(1)
    expect(sources[0].buffer.duration).toBe(2)
    expect(sources[0].start).toHaveBeenCalledWith(10, 0.75)
    context.currentTime = 10.5
    requestAnimationFrame.mock.calls.at(-1)[0]()
    await nextTick()
    expect(seek.element.value).toBe('1.25')

    context.currentTime = 12
    const frame = requestAnimationFrame.mock.calls.at(-1)[0]
    frame()
    await nextTick()
    expect(seek.element.value).toBe('0')
    expect(sources[0].stop).toHaveBeenCalledOnce()
    expect(button(view, 'Putar Semua').element.disabled).toBe(false)
    const frameCount = requestAnimationFrame.mock.calls.length
    frame()
    expect(requestAnimationFrame).toHaveBeenCalledTimes(frameCount)

    await seek.setValue(2)
    await button(view, 'Putar Semua').trigger('click')
    expect(sources[1].start).toHaveBeenCalledWith(12, 0)
    expect(sources[2].start).toHaveBeenCalledWith(12, 0)
    store.setActiveTab('splitter')
    await nextTick()
    expect(sources[1].stop).toHaveBeenCalledOnce()
    expect(sources[2].stop).toHaveBeenCalledOnce()
  })

  it('shows timing metadata for stems without preview URLs and leaves playback idle', async () => {
    store.job = {
      jobId: 'job-without-previews',
      status: 'COMPLETED',
      fileName: 'mix.wav',
      stems: [
        { name: 'percussion', durationSec: '3.5' },
        { name: 'texture' },
      ],
    }
    context.state = 'suspended'
    context.resume.mockRejectedValueOnce(new Error('Audio output is suspended'))
    vi.stubGlobal('webkitAudioContext', window.AudioContext)
    vi.stubGlobal('AudioContext', undefined)
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    expect(context.resume).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
    expect(view.text()).toContain('00:03.5')
    expect(view.text()).toContain('texture')
    await button(view, 'Putar Semua').trigger('click')
    expect(sources).toHaveLength(0)
    expect(button(view, 'Putar Semua').exists()).toBe(true)

    context.state = 'closed'
    store.job = null
    await nextTick()
    expect(gains[0].disconnect).toHaveBeenCalledOnce()
    expect(context.close).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'reject'])('preserves current loading state when a replaced job preview settles (%s)', async (outcome) => {
    const initialStem = { name: 'drums', storageKey: 'older', previewAudioUrl: '/older.wav' }
    const latestStem = { name: 'drums', storageKey: 'latest', previewAudioUrl: '/latest.wav' }
    let resolveOldDecode
    let rejectOldDecode
    let resolveNewDecode
    context.decodeAudioData
      .mockReturnValueOnce(new Promise((resolve, reject) => { resolveOldDecode = resolve; rejectOldDecode = reject }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNewDecode = resolve }))
    store.job = { jobId: 'older', status: 'COMPLETED', stems: [initialStem] }
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()
    await button(view.get('article'), 'Mute').trigger('click')
    store.job = { jobId: 'latest', status: 'COMPLETED', stems: [latestStem] }
    await flushPromises()

    if (outcome === 'resolve') resolveOldDecode(audioBuffer([], 7))
    else rejectOldDecode(new Error('Old preview failed'))
    await flushPromises()
    expect(button(view, 'Memuat...').element.disabled).toBe(true)
    expect(view.find('[role="alert"]').exists()).toBe(false)

    resolveNewDecode(audioBuffer([], 2))
    await flushPromises()
    expect(fetch).toHaveBeenLastCalledWith('/latest.wav', { cache: 'no-store' })
    expect(view.text()).toContain('00:02.0')
    expect(button(view.get('article'), 'Mute').attributes('aria-pressed')).toBe('true')
    await button(view, 'Putar Semua').trigger('click')
    expect(sources[0].buffer.duration).toBe(2)
    expect(gains[1].gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, expect.closeTo(10.005))
    view.vm.stopPlayback()
    await nextTick()
    expect(sources[0].stop).toHaveBeenCalledOnce()
    expect(button(view, 'Putar Semua').exists()).toBe(true)
  })

  it('unlocks actions after failed downloads and a failed Studio handoff', async () => {
    setCompletedJob()
    const errors = ['Unduhan stem gagal', 'Unduhan ZIP gagal', 'Studio gagal menerima stem']
    let rejectZip
    let rejectSend
    vi.spyOn(axios, 'get')
      .mockRejectedValueOnce(new Error(errors[0]))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectZip = reject }))
    vi.spyOn(axios, 'post').mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject }))
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    const single = button(view.findAll('article')[0], 'Unduh')
    await single.trigger('click')
    await flushPromises()
    expect(single.element.disabled).toBe(false)
    expect(store.error).toBe(errors[0])

    const zip = button(view, 'Unduh Semua Stem (ZIP)')
    const send = button(view, 'Kirim ke Studio Workspace')
    await zip.trigger('click')
    expect(zip.text()).toBe('Mengemas ZIP...')
    expect(send.element.disabled).toBe(true)
    rejectZip(new Error(errors[1]))
    await flushPromises()
    expect(zip.element.disabled).toBe(false)
    expect(store.error).toBe(errors[1])

    await send.trigger('click')
    expect(send.text()).toBe('Mengirim ke Studio...')
    expect(zip.element.disabled).toBe(true)
    rejectSend(new Error(errors[2]))
    await flushPromises()
    expect(send.element.disabled).toBe(false)
    expect(store.error).toBe(errors[2])
    expect(router.currentRoute.value.path).toBe('/workbench')
  })

  it('drops a pending preview retry when the completed job loses its stems', async () => {
    setCompletedJob()
    fetch.mockRejectedValueOnce(new Error())
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain('Gagal memuat pratinjau audio stem.')
    const retry = button(view, 'Muat Ulang').element
    store.job = { jobId: 'job-1', status: 'COMPLETED' }
    retry.click()
    await flushPromises()

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(view.findAll('article')).toHaveLength(0)
  })

  it('ignores a download click when a returned stem has no name', async () => {
    setCompletedJob()
    store.job.stems = [{ label: 'Unidentified stem', durationSec: 1 }]
    const downloadStem = vi.spyOn(store, 'downloadStem')
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    const stem = view.get('article')
    expect(stem.text()).toContain('Unidentified stem')
    await button(stem, 'Unduh').trigger('click')
    expect(downloadStem).not.toHaveBeenCalled()
    expect(store.error).toBeNull()
  })

  it('preserves stem controls when Web Audio is unavailable', async () => {
    setCompletedJob()
    vi.stubGlobal('AudioContext', function AudioContext() {
      throw new Error('Web Audio is unavailable')
    })
    const view = mountWorkbench(StemSeparatorTab)
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain('Web Audio is unavailable')
    expect(button(view, 'Putar Semua').element.disabled).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    const drums = view.findAll('article')[0]
    await button(drums, 'Solo').trigger('click')
    await button(drums, 'Mute').trigger('click')
    expect(button(drums, 'Solo').attributes('aria-pressed')).toBe('true')
    expect(button(drums, 'Mute').attributes('aria-pressed')).toBe('true')
  })
})

describe('Asset Splitter', () => {
  const canvasStub = { WaveformSplitterCanvas: true }

  async function openResults() {
    const assets = [
      { storageKey: 'intro.wav', fileName: 'intro.wav', durationSec: 0.4, previewAudioUrl: '/intro.mp3', audioUrl: '/intro.wav' },
      { storageKey: 'outro.wav', fileName: 'outro.wav', durationSec: 0.6, audioUrl: '/outro.wav' },
      { storageKey: 'unavailable.wav', fileName: 'unavailable.wav', durationSec: 0.1 },
    ]
    setCompletedJob()
    store.openStemInSplitter(stems[0])
    store.splitResult = { splitId: 'split-1', sourceFileName: 'drums.wav', totalAssets: assets.length, fadeMs: 15, assets }
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await flushPromises()
    const results = view.findAll('section').find((section) =>
      section.find('h3').exists() && section.get('h3').text().startsWith('Hasil Pemecahan Aset'),
    )
    return { view, results, assets }
  }

  function mockResultAudio() {
    const players = []
    const play = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('Audio', function Audio(src) {
      const audio = { src, play, pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn() }
      players.push(audio)
      return audio
    })
    return { players, play }
  }

  it('detects audio regions, applies edits from canvas and controls, and submits the edited ranges', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.1, 1.5]]))
    const split = vi.spyOn(store, 'executeSplit').mockResolvedValue(undefined)
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()

    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toMatchObject([
      { name: 'drum_loop_01', startSec: 0.15, endSec: 0.55 },
      { name: 'drum_loop_02', startSec: 1.05, endSec: 1.55 },
    ])
    expect(store.splitterSource.rawDurationSec).toBe(2)

    const [first, second] = canvas.props('regions')
    canvas.vm.$emit('update-region-bounds', { id: second.id, startSec: 1.1, endSec: 3 })
    canvas.vm.$emit('select-region', first.id)
    canvas.vm.$emit('seek', 0.35)
    await nextTick()
    await button(view, 'Belah di Playhead').trigger('click')
    expect(canvas.props('regions')).toMatchObject([
      { name: 'drum_loop_01', startSec: 0.15, endSec: 0.35 },
      { name: 'drum_loop_01_part2', startSec: 0.35, endSec: 0.55 },
      { name: 'drum_loop_02', startSec: 1.1, endSec: 2 },
    ])

    await button(view, 'Gabung Berikutnya').trigger('click')
    await view.get('[aria-label="Prefix nama batch"]').setValue(' drum kit! ')
    await button(view, 'Terapkan Prefix').trigger('click')
    await view.get('[aria-label="Nama berkas aset 2"]').setValue(' outro ')
    const fade = view.get('[role="radiogroup"][aria-label="Durasi micro-fade de-clicker"]')
    await button(fade, '30 ms').trigger('click')
    await button(view, 'Proses & Potong 2 Aset (3 Token)').trigger('click')

    expect(split).toHaveBeenCalledExactlyOnceWith({
      regions: [
        { name: 'drum_kit_01', startSec: 0.15, endSec: 0.55 },
        { name: 'outro', startSec: 1.1, endSec: 2 },
      ],
      fadeMs: 30,
    })
  })

  it('rejects empty files and disables splitting when there are no active regions', async () => {
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, new File([], 'empty.wav'))
    expect(view.get('[role="alert"]').text()).toContain('0 byte')
    expect(store.hasSplitterSource).toBe(false)

    await selectFile(view, audioFile('silence.wav'))
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toEqual([])
    expect(view.text()).toContain('Tidak ada segmen aktif terdeteksi')
    expect(button(view, 'Proses & Potong 0 Aset (3 Token)').element.disabled).toBe(true)

    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    await selectFile(view, audioFile())
    await flushPromises()
    expect(canvas.props('regions')).toHaveLength(1)
    expect(button(view, 'Proses & Potong 1 Aset (3 Token)').element.disabled).toBe(false)

    await view.get('[aria-label="Hapus region 1"]').trigger('click')
    expect(canvas.props('regions')).toEqual([])
    expect(button(view, 'Proses & Potong 0 Aset (3 Token)').element.disabled).toBe(true)
  })

  it('reports a failed remote stem load, plays a bounded region on retry, and resets edits', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    fetch.mockResolvedValueOnce({ ok: false, status: 403 })
    setCompletedJob()
    const view = mountWorkbench(AssetSplitterTab, canvasStub)

    await button(view, 'Drums').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('HTTP 403')

    await button(view, 'Bass').trigger('click')
    await flushPromises()
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(fetch).toHaveBeenLastCalledWith('/bass.flac', { cache: 'no-store' })

    await button(view, 'Putar Klip').trigger('click')
    expect(sources[0].start).toHaveBeenCalledWith(10, 0.15, expect.closeTo(0.4))
    await button(view, 'Hentikan').trigger('click')
    expect(sources[0].stop).toHaveBeenCalledOnce()
    await view.get('[aria-label="Nama berkas aset 1"]').setValue('custom')
    await button(view, 'Deteksi Ulang Otomatis').trigger('click')
    expect(view.get('[aria-label="Nama berkas aset 1"]').element.value).toBe('bass_01')
  })

  it('previews one exported asset at a time, prefers preview URLs, and clears playback when it ends', async () => {
    const { results } = await openResults()
    const { players } = mockResultAudio()
    const [intro, outro, unavailable] = results.findAll('button').filter((item) => item.text() === 'Putar Hasil')
    expect(results.text()).toContain('Hasil Pemecahan Aset (3 Berkas)')
    expect(results.text()).toContain('Sumber: drums.wav')
    expect(unavailable.element.disabled).toBe(true)

    await intro.trigger('click')
    expect(players[0].src).toBe('/intro.mp3')
    expect(players[0].preload).toBe('auto')
    expect(intro.text()).toBe('Hentikan')
    const staleEnd = players[0].onended

    await outro.trigger('click')
    expect(players[0].pause).toHaveBeenCalledOnce()
    expect(players[0].removeAttribute).toHaveBeenCalledWith('src')
    expect(players[0].load).toHaveBeenCalledOnce()
    expect(players[0].onended).toBeNull()
    expect(players[1].src).toBe('/outro.wav')
    staleEnd()
    await nextTick()
    expect(outro.text()).toBe('Hentikan')

    players[1].onended()
    await nextTick()
    expect(outro.text()).toBe('Putar Hasil')
    await outro.trigger('click')
    await outro.trigger('click')
    expect(players[2].pause).toHaveBeenCalledOnce()
    expect(outro.text()).toBe('Putar Hasil')
  })

  it('reports playback rejection and media errors and allows preview to be retried', async () => {
    const { view, results } = await openResults()
    const { players, play } = mockResultAudio()
    const preview = button(results, 'Putar Hasil')

    play.mockRejectedValueOnce(new Error('Perangkat audio tidak tersedia'))
    await preview.trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('Perangkat audio tidak tersedia')
    expect(preview.text()).toBe('Putar Hasil')

    play.mockRejectedValueOnce(undefined)
    await preview.trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('Gagal memulai pemutaran pratinjau aset.')

    await preview.trigger('click')
    expect(preview.text()).toBe('Hentikan')
    players[2].onerror()
    await nextTick()
    expect(view.get('[role="alert"]').text()).toContain('Gagal memutar pratinjau aset intro.wav.')
    expect(preview.text()).toBe('Putar Hasil')
  })

  it('exports an asset and a ZIP in the selected format, clearing busy controls after a failed download', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { results, assets } = await openResults()
    const { players } = mockResultAudio()
    const exports = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { exports.push(this.download) })
    const chooseFormat = results.get('button[aria-label="Pilih format ekspor hasil pemecahan aset"]')
    await chooseFormat.trigger('click')
    await button(results.get('[role="listbox"]'), 'FLAC 24-bit').trigger('click')
    expect(store.downloadFormat).toBe('flac24')

    let resolveSingle
    const request = vi.spyOn(axios, 'get').mockReturnValueOnce(new Promise((resolve) => { resolveSingle = resolve }))
    const single = button(results, 'Unduh')
    await single.trigger('click')
    expect(single.element.disabled).toBe(true)
    expect(single.text()).toBe('Mengunduh...')
    const [exportUrl, config] = request.mock.calls[0]
    expect(exportUrl).toMatch(/^\/api\/v1\/workbench\/export\?/)
    expect(Object.fromEntries(new URL(exportUrl, 'https://fixture.example').searchParams)).toEqual({
      storageKey: assets[0].storageKey,
      format: 'flac24',
      fileName: assets[0].fileName,
    })
    expect(config).toEqual({ responseType: 'blob' })
    resolveSingle({ data: new Blob(['export']), headers: { 'content-disposition': 'attachment; filename="intro.flac"' } })
    await flushPromises()
    expect(single.element.disabled).toBe(false)
    expect(exports).toEqual(['intro.flac'])

    request.mockRejectedValueOnce(new Error('Ekspor sedang tidak tersedia'))
    await single.trigger('click')
    await flushPromises()
    expect(single.element.disabled).toBe(false)
    expect(store.error).toBe('Ekspor sedang tidak tersedia')

    await button(results, 'Putar Hasil').trigger('click')
    let rejectZip
    request.mockReturnValueOnce(new Promise((_, reject) => { rejectZip = reject }))
    const zip = button(results, 'Unduh Semua Aset (ZIP)')
    await zip.trigger('click')
    expect(players[0].pause).toHaveBeenCalledOnce()
    expect(zip.element.disabled).toBe(true)
    expect(zip.text()).toBe('Mengemas ZIP...')
    expect(request).toHaveBeenLastCalledWith('/api/v1/workbench/splits/split-1/download-zip?format=flac24', { responseType: 'blob' })

    rejectZip(new Error('ZIP gagal'))
    await flushPromises()
    expect(store.error).toBe('ZIP gagal')
    expect(zip.element.disabled).toBe(false)
    expect(zip.text()).toBe('Unduh Semua Aset (ZIP)')
    await vi.advanceTimersByTimeAsync(1000)
  })

  it('resumes suspended audio, advances the playhead, and crossfades a seek while playing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    context.state = 'suspended'
    context.resume.mockImplementation(async () => { context.state = 'running' })
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()

    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(context.resume).toHaveBeenCalledOnce()
    await button(view, 'Putar Penuh').trigger('click')
    expect(sources[0].start).toHaveBeenCalledWith(10, 0)
    expect(canvas.props('isPlaying')).toBe(true)
    context.currentTime = 10.5
    requestAnimationFrame.mock.calls.at(-1)[0]()
    await nextTick()
    expect(canvas.props('currentTimeSec')).toBe(0.5)

    canvas.vm.$emit('seek', 1.25)
    await nextTick()
    expect(sources[1].start).toHaveBeenCalledWith(10.5, 1.25)
    expect(gains[0].gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, expect.closeTo(10.505))
    expect(sources[0].stop).toHaveBeenCalledWith(expect.closeTo(10.507))
    expect(sources[0].disconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30)
    expect(sources[0].disconnect).toHaveBeenCalledOnce()
    expect(gains[0].disconnect).toHaveBeenCalledOnce()

    await button(view, 'Jeda').trigger('click')
    expect(canvas.props('isPlaying')).toBe(false)
    expect(canvas.props('currentTimeSec')).toBe(1.25)
    await button(view, 'Putar Penuh').trigger('click')
    expect(sources[2].start).toHaveBeenCalledWith(10.5, 1.25)
    context.currentTime = 11.5
    requestAnimationFrame.mock.calls.at(-1)[0]()
    await nextTick()
    expect(canvas.props('isPlaying')).toBe(false)
    expect(canvas.props('currentTimeSec')).toBe(0)

    await button(view, 'Putar Penuh').trigger('click')
    await view.get('[aria-label="Hentikan pratinjau penuh"]').trigger('click')
    expect(sources[3].stop).toHaveBeenCalledOnce()
    expect(canvas.props('currentTimeSec')).toBe(0)
  })

  it('stops a clip at its endpoint and stops active playback when leaving the Splitter tab', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)

    await button(view, 'Putar Klip').trigger('click')
    context.currentTime = 11
    requestAnimationFrame.mock.calls.at(-1)[0]()
    await nextTick()
    expect(canvas.props('isPlaying')).toBe(false)
    expect(canvas.props('currentTimeSec')).toBe(0.55)
    expect(sources[0].stop).toHaveBeenCalledOnce()

    await button(view, 'Putar Klip').trigger('click')
    store.setActiveTab('separator')
    await nextTick()
    expect(canvas.props('isPlaying')).toBe(false)
    expect(sources[1].disconnect).toHaveBeenCalledOnce()
  })

  it('redetects regions from slider settings, bridges short gaps, removes bursts, and caps padding at non-overlapping midpoints', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0, 0.3], [0.38, 0.6], [0.75, 1.05], [1.42, 1.46], [1.89, 2]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toMatchObject([{ startSec: 0, endSec: 1.1 }, { startSec: 1.84, endSec: 2 }])

    await button(view, 'Putar Klip').trigger('click')
    await view.get('#splitter-gap').setValue(100)
    expect(sources[0].stop).toHaveBeenCalledOnce()
    expect(canvas.props('regions')).toMatchObject([
      { startSec: 0, endSec: 0.65 }, { startSec: 0.7, endSec: 1.1 }, { startSec: 1.84, endSec: 2 },
    ])
    await view.get('#splitter-pad').setValue(100)
    expect(canvas.props('regions')).toMatchObject([
      { startSec: 0, endSec: 0.675 }, { startSec: 0.675, endSec: 1.15 }, { startSec: 1.79, endSec: 2 },
    ])
    await view.get('#splitter-min-asset').setValue(1000)
    expect(canvas.props('regions')).toEqual([])
    expect(view.text()).toContain('Tidak ada segmen aktif terdeteksi')
  })

  it('validates dropped files, retains a valid source on invalid replacement, and switches canvas tools', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    const input = view.get('input[type="file"]')
    await input.trigger('dragover')
    await input.trigger('dragleave')
    await input.trigger('drop', { dataTransfer: { files: [audioFile('notes.txt')] } })
    expect(view.get('[role="alert"]').text()).toContain('Format berkas tidak didukung')
    expect(store.hasSplitterSource).toBe(false)

    await input.trigger('drop', { dataTransfer: { files: [audioFile('source.WAV')] } })
    await flushPromises()
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(store.splitterSource.fileName).toBe('source.WAV')
    const largeFile = audioFile('oversize.wav')
    Object.defineProperty(largeFile, 'size', { value: 100 * 1024 * 1024 + 1 })
    await selectFile(view, largeFile)
    expect(view.get('[role="alert"]').text()).toContain('batas maksimal 100 MB')
    expect(store.splitterSource.fileName).toBe('source.WAV')

    const tools = view.get('[aria-label="Mode alat kanvas"]')
    const canvas = view.getComponent(WaveformSplitterCanvas)
    await button(tools, 'Mode Belah').trigger('click')
    expect(canvas.props('toolMode')).toBe('split')
    await button(tools, 'Pilih & Scrub').trigger('click')
    expect(canvas.props('toolMode')).toBe('select')
  })

  it('rejects out-of-range split points and stops clip playback when that region is edited', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.1, 1.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    const [first] = canvas.props('regions')
    await view.get('[aria-label="Nama berkas aset 1"]').setValue('hit_part2')
    await button(view, 'Putar Klip').trigger('click')

    canvas.vm.$emit('split-region-at', { id: 'obsolete-region', timeSec: 0.35 })
    canvas.vm.$emit('split-region-at', { id: first.id, timeSec: 0.17 })
    canvas.vm.$emit('split-region-at', { id: first.id, timeSec: 0.53 })
    await nextTick()
    expect(canvas.props('regions')).toHaveLength(2)
    expect(canvas.props('isPlaying')).toBe(true)

    canvas.vm.$emit('split-region-at', { id: first.id, timeSec: 0.35 })
    await nextTick()
    expect(sources[0].stop).toHaveBeenCalledOnce()
    expect(canvas.props('regions')).toMatchObject([
      { name: 'hit_part2', startSec: 0.15, endSec: 0.35 },
      { name: 'hit_part3', startSec: 0.35, endSec: 0.55 },
      { name: 'drum_loop_02', startSec: 1.05, endSec: 1.55 },
    ])

    const clipButtons = () => view.findAll('button').filter((item) => item.text() === 'Putar Klip')
    await clipButtons()[1].trigger('click')
    await button(view, 'Gabung Berikutnya').trigger('click')
    expect(sources[1].stop).toHaveBeenCalledOnce()
    expect(canvas.props('regions')).toHaveLength(2)
    expect(canvas.props('regions')[0]).toMatchObject({ name: 'hit_part2', startSec: 0.15, endSec: 0.55 })

    await clipButtons()[1].trigger('click')
    await view.get('[aria-label="Hapus region 2"]').trigger('click')
    expect(sources[2].stop).toHaveBeenCalledOnce()
    expect(canvas.props('regions')).toHaveLength(1)
    expect(canvas.props('selectedRegionId')).toBe(first.id)
  })

  it('blocks a split above the 100-region limit and enables processing again at 100', async () => {
    const bursts = Array.from({ length: 101 }, (_, index) => [index / 4, index / 4 + 0.12])
    context.decodeAudioData.mockResolvedValue(audioBuffer(bursts, 26))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    await view.get('#splitter-gap').setValue(100)
    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toHaveLength(101)
    expect(view.get('[role="alert"]').text()).toContain('batas maksimal 100 aset')
    expect(button(view, 'Proses & Potong 101 Aset (3 Token)').element.disabled).toBe(true)

    const [first] = canvas.props('regions')
    canvas.vm.$emit('split-region-at', { id: first.id, timeSec: 0.08 })
    await nextTick()
    expect(canvas.props('regions')).toHaveLength(101)
    expect(view.text()).toContain('Maksimal 100 segmen per pemrosesan.')

    await view.get('[aria-label="Hapus region 101"]').trigger('click')
    expect(canvas.props('regions')).toHaveLength(100)
    expect(button(view, 'Proses & Potong 100 Aset (3 Token)').element.disabled).toBe(false)
  })

  it.each(['resolve', 'reject'])('ignores a stale decode when an older source completes with %s', async (outcome) => {
    let resolveOlder
    let rejectOlder
    const older = new Promise((resolve, reject) => { resolveOlder = resolve; rejectOlder = reject })
    context.decodeAudioData
      .mockReturnValueOnce(older)
      .mockResolvedValueOnce(audioBuffer([[0.8, 1.2]], 3))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('older.wav'))
    await flushPromises()
    expect(view.text()).toContain('Mendekode & menganalisis segmen audio')

    await selectFile(view, audioFile('latest.wav'))
    await flushPromises()
    if (outcome === 'resolve') resolveOlder(audioBuffer([[0.1, 0.4]]))
    else rejectOlder(new Error('Older file could not decode'))
    await flushPromises()

    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toMatchObject([{ name: 'latest_01', startSec: 0.75, endSec: 1.25 }])
    expect(canvas.props('durationSec')).toBe(3)
    expect(store.splitterSource.fileName).toBe('latest.wav')
    expect(view.find('[role="alert"]').exists()).toBe(false)
  })

  it('enables both manual region buttons after a selected silent file finishes decoding', async () => {
    let finishDecode
    const pendingDecode = new Promise((resolve) => { finishDecode = resolve })
    context.decodeAudioData.mockReturnValueOnce(pendingDecode)
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    const manualButtons = () => view.findAll('button').filter((control) => control.text() === 'Tambah Region Manual')

    expect(manualButtons()).toHaveLength(0)
    await selectFile(view, audioFile('room.wav'))
    await flushPromises()
    expect(context.decodeAudioData).toHaveBeenCalledOnce()
    expect(manualButtons().map((control) => control.element.disabled)).toEqual([true])

    finishDecode(audioBuffer())
    await flushPromises()
    expect(manualButtons().map((control) => control.element.disabled)).toEqual([false, false])
    await manualButtons()[1].trigger('click')
    expect(view.getComponent(WaveformSplitterCanvas).props('regions')).toMatchObject([
      { name: 'room_01', startSec: 0, endSec: 2 },
    ])
    expect(view.get('[aria-label="Nama berkas aset 1"]').element.value).toBe('room_01')
    expect(manualButtons().map((control) => control.element.disabled)).toEqual([true])
  })

  it('adds manual regions in the largest gaps, selects them, and disables adding when space runs out', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.1, 1.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('!!!.wav'))
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    const add = button(view, 'Tambah Region Manual')
    expect(canvas.props('regions').map(({ name }) => name)).toEqual(['asset_01', 'asset_02'])
    for (const [name, startSec, endSec] of [
      ['asset_03', 0.55, 1.05],
      ['asset_04', 1.55, 2],
      ['asset_05', 0, 0.15],
    ]) {
      await add.trigger('click')
      const region = canvas.props('regions').find((item) => item.name === name)
      expect(region).toMatchObject({ startSec, endSec })
      expect(canvas.props('selectedRegionId')).toBe(region.id)
    }
    expect(add.element.disabled).toBe(true)
    expect(view.text()).toContain('Edit Manual')

    await view.get('[aria-label="Hapus region 2"]').trigger('click')
    expect(canvas.props('selectedRegionId')).toBe(canvas.props('regions')[0].id)
    expect(add.element.disabled).toBe(false)
    await view.get('[aria-label="Hapus region 1"]').trigger('click')
    expect(canvas.props('selectedRegionId')).toBe(canvas.props('regions')[0].id)
    await button(view, 'Terapkan Prefix').trigger('click')
    expect(canvas.props('regions').map(({ name }) => name)).toEqual(['asset_01', 'asset_02', 'asset_03'])

    await view.get('#splitter-min-asset').setValue(1000)
    expect(canvas.props('regions')).toEqual([])
    const emptyStateAdd = view.findAll('button').filter((control) => control.text() === 'Tambah Region Manual').at(-1)
    await emptyStateAdd.trigger('click')
    expect(canvas.props('regions')).toMatchObject([{ name: 'asset_01', startSec: 0, endSec: 2 }])
    expect(add.element.disabled).toBe(true)
  })

  it('updates bounds against neighbors and chooses the region under the playhead', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.1, 1.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    const [first, second] = canvas.props('regions')
    canvas.vm.$emit('update-region-bounds', { id: 'missing', startSec: 0, endSec: 2 })
    canvas.vm.$emit('update-region-bounds', { id: first.id, startSec: -0.1, endSec: 1.25 })
    canvas.vm.$emit('update-region-bounds', { id: second.id, startSec: '', endSec: 1.5 })
    await nextTick()
    expect(canvas.props('regions')).toMatchObject([{ startSec: 0, endSec: 1.05 }, { startSec: 1.05, endSec: 1.5 }])
    expect(canvas.props('selectedRegionId')).toBe(first.id)

    canvas.vm.$emit('select-region', second.id)
    const firstCard = view.get('[aria-label="Nama berkas aset 1"]').element.closest('.cursor-pointer')
    firstCard.click()
    await nextTick()
    expect(canvas.props('selectedRegionId')).toBe(first.id)
    canvas.vm.$emit('seek', 1.3)
    await nextTick()
    await button(view, 'Belah di Playhead').trigger('click')
    expect(canvas.props('regions')).toMatchObject([
      { id: first.id, startSec: 0, endSec: 1.05 },
      { id: second.id, startSec: 1.05, endSec: 1.3 },
      { name: 'drum_loop_02_part2', startSec: 1.3, endSec: 1.5 },
    ])
  })

  it('shows split upload progress and submits generated names when labels are blank', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.1, 1.5]]))
    let finishSplit
    const split = vi.spyOn(store, 'executeSplit').mockImplementation(async () => {
      store.isSplitting = true
      await new Promise((resolve) => { finishSplit = resolve })
      store.isSplitting = false
    })
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const threshold = view.get('#splitter-threshold')
    await threshold.setValue(-35)
    expect(view.text()).toContain('-35 dB')
    await view.get('[aria-label="Nama berkas aset 1"]').setValue('')
    await view.get('[aria-label="Nama berkas aset 2"]').setValue('   ')
    await button(view, 'Proses & Potong 2 Aset (3 Token)').trigger('click')
    expect(button(view, 'Memotong & Mengunggah Aset...').element.disabled).toBe(true)
    store.uploadProgress = 65
    await nextTick()
    expect(button(view, 'Mengunggah Audio (65%)...').element.disabled).toBe(true)
    store.uploadProgress = 100
    await nextTick()
    expect(button(view, 'Memotong & Mengunggah Aset...').element.disabled).toBe(true)

    finishSplit()
    await flushPromises()
    expect(split).toHaveBeenCalledExactlyOnceWith({
      fadeMs: 15,
      regions: [
        { name: 'drum_loop_01', startSec: 0.15, endSec: 0.55 },
        { name: 'drum_loop_02', startSec: 1.05, endSec: 1.55 },
      ],
    })
    expect(button(view, 'Proses & Potong 2 Aset (3 Token)').element.disabled).toBe(false)
  })

  it('handles cancelled file picks, a source decode with no message, and a short replacement', async () => {
    context.decodeAudioData
      .mockRejectedValueOnce({})
      .mockResolvedValueOnce(audioBuffer([], 0.025))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    const input = view.get('input[type="file"]')
    await input.trigger('change')
    await input.trigger('drop')
    expect(store.hasSplitterSource).toBe(false)

    await selectFile(view, audioFile())
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('Gagal mendekode berkas audio')
    expect(button(view, 'Tambah Region Manual').element.disabled).toBe(true)
    await view.get('#splitter-threshold').setValue(-35)
    expect(view.get('[role="alert"]').text()).toContain('Gagal mendekode berkas audio')

    await selectFile(view, audioFile('short.wav'))
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('regions')).toEqual([])
    expect(canvas.props('durationSec')).toBe(0.025)
    expect(button(view, 'Tambah Region Manual').element.disabled).toBe(true)
    expect(view.find('[role="alert"]').exists()).toBe(false)

    canvas.vm.$emit('seek', 0.025)
    await nextTick()
    await button(view, 'Putar Penuh').trigger('click')
    expect(sources[0].start).toHaveBeenCalledWith(10, 0)
    view.vm.stopPlayback()
    await nextTick()
    expect(sources[0].stop).toHaveBeenCalledOnce()
  })

  it('ignores errors from superseded result previews and guards assets without a storage key', async () => {
    const { view, results } = await openResults()
    store.splitResult.assets.push({ name: 'unindexed', previewAudioUrl: '/unindexed.wav' })
    await nextTick()
    const { players, play } = mockResultAudio()
    let rejectFirstPlay
    play.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstPlay = reject }))
    const [intro, outro, , unindexed] = results.findAll('button').filter((control) => control.text() === 'Putar Hasil')
    await unindexed.trigger('click')
    expect(players).toHaveLength(0)
    const unavailableAsset = results.findAll('button').filter((item) => item.text() === 'Unduh').at(-1)
    const download = vi.spyOn(store, 'downloadSplitAsset')
    await unavailableAsset.trigger('click')
    expect(download).not.toHaveBeenCalled()

    await intro.trigger('click')
    const staleError = players[0].onerror
    await outro.trigger('click')
    staleError()
    rejectFirstPlay(new Error('Previous preview failed'))
    await flushPromises()
    expect(outro.text()).toBe('Hentikan')
    expect(view.find('[role="alert"]').exists()).toBe(false)

    store.splitResult.assets.push({ name: 'fallback', storageKey: 'fallback.wav', audioUrl: '/fallback.wav' })
    await nextTick()
    await results.findAll('button').filter((item) => item.text() === 'Putar Hasil').at(-1).trigger('click')
    players[2].onerror()
    await nextTick()
    expect(view.get('[role="alert"]').text()).toContain('Gagal memutar pratinjau aset fallback.')
  })

  it('uses a pending batch prefix for newly added and redetected regions', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('break.wav'))
    await flushPromises()

    await view.get('[aria-label="Prefix nama batch"]').setValue(' Percussion Kit! ')
    await button(view, 'Tambah Region Manual').trigger('click')
    expect(view.get('[aria-label="Nama berkas aset 1"]').element.value).toBe('break_01')
    expect(view.get('[aria-label="Nama berkas aset 2"]').element.value).toBe('Percussion_Kit_02')

    await button(view, 'Deteksi Ulang Otomatis').trigger('click')
    expect(view.get('[aria-label="Nama berkas aset 1"]').element.value).toBe('Percussion_Kit_01')
    expect(view.find('[aria-label="Nama berkas aset 2"]').exists()).toBe(false)
  })

  it('stops the old clip and ignores its queued animation frame after redetection', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)

    await button(view, 'Putar Klip').trigger('click')
    const [tick] = requestAnimationFrame.mock.lastCall
    const scheduledFrames = requestAnimationFrame.mock.calls.length
    await button(view, 'Deteksi Ulang Otomatis').trigger('click')
    const position = canvas.props('currentTimeSec')
    context.currentTime = 10.1
    tick()
    await nextTick()

    expect(sources[0].stop).toHaveBeenCalledOnce()
    expect(canvas.props('isPlaying')).toBe(false)
    expect(canvas.props('currentTimeSec')).toBe(position)
    expect(requestAnimationFrame).toHaveBeenCalledTimes(scheduledFrames)
    expect(button(view, 'Putar Klip').element.disabled).toBe(false)
  })

  it('uses WebKit audio fallback and releases playback if the context is already closed', async () => {
    const WebKitAudioContext = window.AudioContext
    vi.stubGlobal('AudioContext', undefined)
    vi.stubGlobal('webkitAudioContext', WebKitAudioContext)
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    await button(view, 'Putar Klip').trigger('click')
    expect(sources[0].start).toHaveBeenCalledWith(10, 0.15, expect.closeTo(0.4))

    context.state = 'closed'
    view.unmount()
    wrapper = undefined

    expect(sources[0].disconnect).toHaveBeenCalledOnce()
    expect(gains[0].disconnect).toHaveBeenCalledOnce()
    expect(context.close).not.toHaveBeenCalled()
  })

  it('ignores a clip shorter than the minimum after rounding the sample threshold', async () => {
    const sampleRate = 11025
    const samples = new Float32Array(551).fill(0.5)
    context.decodeAudioData.mockResolvedValue({
      duration: samples.length / sampleRate,
      length: samples.length,
      numberOfChannels: 1,
      sampleRate,
      getChannelData: () => samples,
    })
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('short-click.wav'))
    await flushPromises()
    await view.get('#splitter-min-asset').setValue(50)

    const canvas = view.getComponent(WaveformSplitterCanvas)
    expect(canvas.props('peaks')).toContain(0.5)
    expect(canvas.props('regions')).toEqual([])
    expect(button(view, 'Proses & Potong 0 Aset (3 Token)').element.disabled).toBe(true)
  })

  it('ignores a selection from the old waveform after regenerating the regions', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    const [oldRegion] = canvas.props('regions')

    button(view, 'Deteksi Ulang Otomatis').element.click()
    canvas.vm.$emit('select-region', oldRegion.id)
    canvas.vm.$emit('seek', 0.35)
    await nextTick()
    const [newRegion] = canvas.props('regions')
    expect(newRegion.id).not.toBe(oldRegion.id)
    await button(view, 'Belah di Playhead').trigger('click')

    expect(canvas.props('regions')).toMatchObject([
      { id: newRegion.id, startSec: 0.15, endSec: 0.35 },
      { startSec: 0.35, endSec: 0.55 },
    ])
  })

  it('clamps late waveform seeks during replacement and ignores non-finite seek input', async () => {
    let finishReplacement
    const pendingReplacement = new Promise((resolve) => { finishReplacement = resolve })
    context.decodeAudioData
      .mockResolvedValueOnce(audioBuffer([[0.2, 0.5]]))
      .mockReturnValueOnce(pendingReplacement)
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('first.wav'))
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    canvas.vm.$emit('seek', 1.25)
    await nextTick()
    expect(canvas.props('currentTimeSec')).toBe(1.25)

    await selectFile(view, audioFile('replacement.wav'))
    await flushPromises()
    canvas.vm.$emit('seek', 1.25)
    await nextTick()
    expect(canvas.props('currentTimeSec')).toBe(0)
    expect(button(view, 'Putar Penuh').element.disabled).toBe(true)

    finishReplacement(audioBuffer([[0.1, 0.4]], 1))
    await flushPromises()
    canvas.vm.$emit('seek', NaN)
    await nextTick()
    expect(canvas.props('currentTimeSec')).toBe(0)
    expect(button(view, 'Putar Penuh').element.disabled).toBe(false)
  })

  it('creates a fallback right-hand label and ignores a second split at the same playhead', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    await view.get('[aria-label="Nama berkas aset 1"]').setValue('')
    canvas.vm.$emit('seek', 0.35)
    await nextTick()

    const split = button(view, 'Belah di Playhead').element
    split.click()
    split.click()
    await nextTick()

    expect(canvas.props('regions')).toMatchObject([
      { name: '', startSec: 0.15, endSec: 0.35 },
      { name: 'asset_part2', startSec: 0.35, endSec: 0.55 },
    ])
    expect(split.disabled).toBe(true)
  })

  it('keeps region edits consistent when controls are clicked again before the list updates', async () => {
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile('room.wav'))
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)

    const add = button(view, 'Tambah Region Manual').element
    add.click()
    add.click()
    await nextTick()
    expect(canvas.props('regions')).toMatchObject([{ name: 'room_01', startSec: 0, endSec: 2 }])
    expect(add.disabled).toBe(true)

    canvas.vm.$emit('seek', 1)
    await nextTick()
    await button(view, 'Belah di Playhead').trigger('click')
    const merge = button(view, 'Gabung Berikutnya').element
    merge.click()
    merge.click()
    await nextTick()
    expect(canvas.props('regions')).toMatchObject([{ name: 'room_01', startSec: 0, endSec: 2 }])

    const remove = view.get('[aria-label="Hapus region 1"]').element
    remove.click()
    remove.click()
    await nextTick()
    expect(canvas.props('regions')).toEqual([])
    expect(canvas.props('selectedRegionId')).toBeNull()
    expect(add.disabled).toBe(false)
  })

  it('keeps a playable region when canvas bounds collapse against the next region', async () => {
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5], [1.2, 1.6]]))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile())
    await flushPromises()
    const canvas = view.getComponent(WaveformSplitterCanvas)
    const [first, second] = canvas.props('regions')
    expect(second.startSec).toBe(1.15)

    canvas.vm.$emit('update-region-bounds', { id: first.id, startSec: second.startSec, endSec: 0 })
    await nextTick()

    const [edited, neighbor] = canvas.props('regions')
    expect(edited.endSec - edited.startSec).toBeGreaterThanOrEqual(0.05)
    expect(edited.endSec).toBeLessThanOrEqual(neighbor.startSec)
    expect(neighbor).toEqual(second)
    expect(button(view, 'Putar Klip').element.disabled).toBe(false)
  })

  it('rejects an unnamed file before allocating an audio context', async () => {
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await selectFile(view, audioFile(''))

    expect(view.get('[role="alert"]').text()).toContain('Format berkas tidak didukung')
    expect(store.hasSplitterSource).toBe(false)
    expect(context.decodeAudioData).not.toHaveBeenCalled()
    view.unmount()
    wrapper = undefined
    expect(context.close).not.toHaveBeenCalled()
  })

  it('submits an unlisted stem once per split and unlocks retry after a rejected request', async () => {
    const guitar = { name: 'guitar', storageKey: 'guitar.flac', previewAudioUrl: '/guitar.mp3', durationSec: 2 }
    store.job = { jobId: 'job-1', fileName: 'band.wav', status: 'COMPLETED', stems: [guitar] }
    context.decodeAudioData.mockResolvedValue(audioBuffer([[0.2, 0.5]]))
    let rejectSplit
    const post = vi.spyOn(axios, 'post').mockReturnValueOnce(new Promise((_, reject) => { rejectSplit = reject }))
    const view = mountWorkbench(AssetSplitterTab, canvasStub)
    await button(view, 'guitar').trigger('click')
    await flushPromises()

    const split = button(view, 'Proses & Potong 1 Aset (3 Token)').element
    split.click()
    split.click()
    await nextTick()
    expect(split.disabled).toBe(true)
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/workbench/split', {
      jobId: 'job-1',
      stemName: 'guitar',
      regions: [{ name: 'guitar_01', startSec: 0.15, endSec: 0.55 }],
      fadeMs: 15,
    })

    rejectSplit(new Error('Pemrosesan stem gagal'))
    await flushPromises()
    expect(store.error).toBe('Pemrosesan stem gagal')
    expect(split.disabled).toBe(false)
    expect(view.get('[aria-label="Nama berkas aset 1"]').element.value).toBe('guitar_01')
  })
})
