import { flushPromises, shallowMount } from '@vue/test-utils'
import axios from 'axios'
import { nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MultitrackAuditionPanel from '../src/components/audio/MultitrackAuditionPanel.vue'
import TrackTallyButtons from '../src/components/audio/TrackTallyButtons.vue'
import WaveformPlayerCanvas from '../src/components/audio/WaveformPlayerCanvas.vue'
import { useMultitrackPlayer } from '../src/composables/useMultitrackPlayer'

vi.mock('axios', () => ({ default: { get: vi.fn() } }))
vi.mock('../src/composables/useMultitrackPlayer', () => ({ useMultitrackPlayer: vi.fn() }))

const session = { id: 'studio-mix', status: 'COMPLETED', updatedAt: '2026-11-30T10:00:00Z' }
const audioSourcesUrl = '/api/v1/sessions/studio-mix/audio-sources'

function makeTrack(overrides = {}) {
  return {
    id: 'kick',
    name: 'Kick',
    duration: 62.75,
    rawPeaks: [0.2, 0.4],
    repairedPeaks: [0.3, 0.5],
    hasRepairedAudio: true,
    isMuted: false,
    isSolo: false,
    volume: 1,
    pan: 0,
    ...overrides,
  }
}

function makePlayer() {
  const player = {
    tracks: ref([]),
    duration: ref(0),
    currentTime: ref(0),
    isLoading: ref(false),
    isPlaying: ref(false),
    loadError: ref(null),
    loadingProgress: ref(0),
    playbackMode: ref('B'),
    isMonoCheck: ref(false),
    masterVolume: ref(1),
    peakLeft: ref(-60),
    peakRight: ref(-60),
    getGoniometerData: vi.fn(),
    dispose: vi.fn(),
  }
  const trackById = (id) => player.tracks.value.find((track) => track.id === id)
  return {
    ...player,
    loadSessionAudio: vi.fn(async (tracks) => {
      player.loadError.value = null
      player.tracks.value = tracks
      player.duration.value = 62.75
    }),
    setPlaybackMode: vi.fn((mode) => { player.playbackMode.value = mode }),
    toggleMonoCheck: vi.fn(() => { player.isMonoCheck.value = !player.isMonoCheck.value }),
    setMasterVolume: vi.fn((volume) => { player.masterVolume.value = volume }),
    play: vi.fn(() => { player.isPlaying.value = true }),
    pause: vi.fn(() => { player.isPlaying.value = false }),
    stop: vi.fn(() => {
      player.isPlaying.value = false
      player.currentTime.value = 0
    }),
    seek: vi.fn((seconds) => { player.currentTime.value = seconds }),
    toggleTrackMute: vi.fn((id) => {
      const track = trackById(id)
      track.isMuted = !track.isMuted
    }),
    toggleTrackSolo: vi.fn((id) => {
      const track = trackById(id)
      track.isSolo = !track.isSolo
    }),
    setTrackPan: vi.fn(),
    setTrackVolume: vi.fn(),
  }
}

function keydown(options, target = window) {
  const event = new KeyboardEvent('keydown', { ...options, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

describe('multitrack audition panel', () => {
  let player
  let wrapper

  beforeEach(() => {
    axios.get.mockReset()
    player = makePlayer()
    useMultitrackPlayer.mockReturnValue(player)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    vi.restoreAllMocks()
  })

  function openPanel(props = {}) {
    wrapper = shallowMount(MultitrackAuditionPanel, {
      props: { session, ...props },
      attachTo: document.body,
    })
    return wrapper
  }

  function button(text) {
    const match = wrapper.findAll('button').find((element) => element.text().includes(text))
    expect(match, `button containing "${text}"`).toBeDefined()
    return match
  }

  async function mountLoaded(tracks = [makeTrack()], props) {
    axios.get.mockResolvedValue({ data: { tracks } })
    openPanel(props)
    await flushPromises()
  }

  it('recomputes repaired-audio availability when the loaded tracks change', async () => {
    await mountLoaded([makeTrack({ hasRepairedAudio: false, isRepairedAudioUnavailable: true })])
    expect(wrapper.vm.hasAnyRepairedAudio).toBe(false)
    expect(wrapper.text()).toContain('Hasil perbaikan tidak tersedia')
    await button('A: Audio Asli').trigger('click')
    expect(wrapper.text()).not.toContain('Hasil perbaikan tidak tersedia')

    player.tracks.value.push(makeTrack({ id: 'bass', name: 'Bass' }))
    expect(wrapper.vm.hasAnyRepairedAudio).toBe(true)

    player.tracks.value = player.tracks.value.filter((track) => track.id !== 'bass')
    expect(wrapper.vm.hasAnyRepairedAudio).toBe(false)
  })

  it('tracks source-fetch progress, reports empty and decode failures, and recovers on retry', async () => {
    let rejectSources
    axios.get.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSources = reject }))
    const track = makeTrack()
    let finishDecode
    player.loadSessionAudio.mockImplementationOnce(() => {
      player.isLoading.value = true
      player.loadingProgress.value = 37
      return new Promise((resolve) => {
        finishDecode = () => {
          player.isLoading.value = false
          player.loadError.value = 'Buffer gagal didekode'
          resolve()
        }
      })
    })
    axios.get
      .mockResolvedValueOnce({ data: {} })
      .mockResolvedValue({ data: { tracks: [track] } })
    openPanel()
    await nextTick()
    expect(wrapper.text()).toContain('Mengambil lisensi streaming audio...')
    expect(wrapper.text()).toContain('0%')

    rejectSources(new Error('Koneksi terputus'))
    await flushPromises()
    expect(wrapper.text()).toContain('Koneksi terputus')

    await button('Coba Muat Ulang').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Tidak ada stem audio yang tersedia pada sesi ini.')
    expect(player.loadSessionAudio).not.toHaveBeenCalled()

    await button('Coba Muat Ulang').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('37%')
    finishDecode()
    await flushPromises()
    expect(wrapper.text()).toContain('Buffer gagal didekode')

    await button('Coba Muat Ulang').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Pemutar Audisi A/B Komparatif')
    expect(wrapper.text()).not.toContain('Buffer gagal didekode')
    expect(player.loadSessionAudio).toHaveBeenLastCalledWith([track])
    expect(axios.get).toHaveBeenCalledTimes(4)
    expect(axios.get).toHaveBeenLastCalledWith(audioSourcesUrl, { params: { _t: expect.any(Number) } })
  })

  it('shows decode-specific progress when the player is loading a decoded session', async () => {
    await mountLoaded()
    player.isLoading.value = true
    player.loadingProgress.value = 51
    await nextTick()
    expect(wrapper.text()).toContain('Mendekode buffer stem multitrack ke memori...')
    expect(wrapper.text()).toContain('51%')
    expect(wrapper.text()).not.toContain('Putar/Jeda')
  })

  it('renders a fallback error and refreshes audio from the sync button', async () => {
    const olderTrack = makeTrack()
    const syncedTrack = makeTrack({ name: 'Kick (synced)' })
    axios.get
      .mockRejectedValueOnce({})
      .mockResolvedValueOnce({ data: { tracks: [olderTrack] } })
      .mockResolvedValueOnce({ data: { tracks: [syncedTrack] } })
    openPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('Gagal memuat sumber audio')
    await button('Coba Muat Ulang').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(olderTrack.name)

    await button('Sinkronkan Audio').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(syncedTrack.name)
    expect(player.loadSessionAudio.mock.calls).toEqual([[[olderTrack]], [[syncedTrack]]])
  })

  it('refreshes repaired sources on status or timestamp changes and when reopened with a missing repair', async () => {
    const rawTrack = makeTrack({ hasRepairedAudio: false, repairedPeaks: undefined })
    await mountLoaded([rawTrack])
    await wrapper.setProps({ isOpen: false })
    await wrapper.setProps({ isOpen: true })
    expect(axios.get).toHaveBeenCalledOnce()

    await wrapper.setProps({ session: { ...session, status: 'REPAIRED' } })
    await flushPromises()
    expect(axios.get).toHaveBeenCalledTimes(2)
    await wrapper.setProps({ session: { ...session, status: 'REPAIRED' } })
    expect(axios.get).toHaveBeenCalledTimes(2)

    const newer = { ...session, status: 'REPAIRED', updatedAt: '2026-11-30T10:05:00Z' }
    await wrapper.setProps({ session: newer })
    await flushPromises()
    expect(axios.get).toHaveBeenCalledTimes(3)

    await wrapper.setProps({ isOpen: false })
    player.isLoading.value = true
    await wrapper.setProps({ isOpen: true })
    expect(axios.get).toHaveBeenCalledTimes(3)

    await wrapper.setProps({ isOpen: false })
    player.isLoading.value = false
    axios.get.mockResolvedValue({ data: { tracks: [makeTrack()] } })
    await wrapper.setProps({ isOpen: true })
    await flushPromises()
    expect(axios.get).toHaveBeenCalledTimes(4)
    expect(player.tracks.value[0].hasRepairedAudio).toBe(true)

    await wrapper.setProps({ isOpen: false })
    await wrapper.setProps({ isOpen: true })
    expect(axios.get).toHaveBeenCalledTimes(4)
    await wrapper.setProps({ session: { ...newer, status: 'COMPLETED' } })
    expect(axios.get).toHaveBeenCalledTimes(4)
  })

  it('handles transport controls and shortcuts only while the panel is open and focus is outside inputs', async () => {
    await mountLoaded()
    const playButton = () => wrapper.get('button[title="Putar Semua Trek (Spasi)"]')
    const pauseButton = () => wrapper.get('button[title="Jeda (Spasi)"]')
    await playButton().trigger('click')
    expect(player.play).toHaveBeenCalledOnce()
    await pauseButton().trigger('click')
    expect(player.pause).toHaveBeenCalledOnce()
    await button('A: Audio Asli').trigger('click')
    expect(button('A: Audio Asli').attributes('aria-pressed')).toBe('true')
    await button('B: Hasil Perbaikan').trigger('click')
    expect(button('B: Hasil Perbaikan').attributes('aria-pressed')).toBe('true')
    await button('Mono Check (L+R)').trigger('click')
    expect(button('Mono Check (L+R)').attributes('aria-pressed')).toBe('true')
    expect(keydown({ code: 'Space' }).defaultPrevented).toBe(true)
    expect(player.play).toHaveBeenCalledTimes(2)
    expect(keydown({ code: 'Space' }).defaultPrevented).toBe(true)
    expect(player.pause).toHaveBeenCalledTimes(2)

    keydown({ key: 'A' })
    keydown({ key: 'b' })
    keydown({ key: 'B' })
    keydown({ key: 'M' })
    keydown({ key: 'Escape' })
    expect(player.setPlaybackMode.mock.calls).toEqual([['A'], ['B'], ['A'], ['B'], ['B']])
    expect(player.toggleMonoCheck).toHaveBeenCalledTimes(2)

    const masterRange = wrapper.get('input[title="Master Output Volume"]')
    await masterRange.setValue(1.25)
    expect(player.setMasterVolume).toHaveBeenCalledExactlyOnceWith(1.25)
    expect(wrapper.text()).toContain('125%')
    expect(keydown({ code: 'Space' }, masterRange.element).defaultPrevented).toBe(false)
    const textarea = document.createElement('textarea')
    wrapper.element.append(textarea)
    keydown({ key: 'a' }, textarea)
    textarea.remove()
    expect(player.setPlaybackMode).toHaveBeenCalledTimes(5)

    await playButton().trigger('click')
    await wrapper.setProps({ isOpen: false })
    expect(player.pause).toHaveBeenCalledTimes(3)
    expect(keydown({ code: 'Space' }).defaultPrevented).toBe(false)
    expect(player.play).toHaveBeenCalledTimes(3)
    await wrapper.setProps({ isOpen: true })
    await wrapper.get('button[title="Hentikan & Reset"]').trigger('click')
    expect(player.stop).toHaveBeenCalledOnce()

    wrapper.unmount()
    wrapper = undefined
    expect(player.dispose).toHaveBeenCalledOnce()
    expect(keydown({ code: 'Space' }).defaultPrevented).toBe(false)
    expect(player.play).toHaveBeenCalledTimes(3)
  })

  it('binds waveform modes and fallbacks, dims muted or unsoloed stems, and updates channel controls', async () => {
    await mountLoaded([
      makeTrack(),
      makeTrack({ id: 'snare', name: undefined, fileName: 'snare.wav', rawPeaks: [0.15], repairedPeaks: undefined }),
      makeTrack({ id: 'bass', name: undefined, rawPeaks: undefined, repairedPeaks: [0.1] }),
      makeTrack({ id: 'missing', name: 'Missing', rawPeaks: undefined, repairedPeaks: undefined, duration: -1 }),
    ])
    const [master, kick, snare, bass, missing] = wrapper.findAllComponents(WaveformPlayerCanvas)
    const [kickTally, snareTally] = wrapper.findAllComponents(TrackTallyButtons)
    expect(wrapper.text()).toContain('01:02.7')
    expect(wrapper.text()).toContain('00:00.0')
    expect(wrapper.text()).toContain('Trek Audio')
    expect(wrapper.text()).toContain('snare.wav')
    expect(kick.props('peaks')).toEqual([0.3, 0.5])
    expect(snare.props('peaks')).toEqual([0.15])
    expect(bass.props('peaks')).toEqual([0.1])
    expect(missing.props('peaks')).toEqual([])
    expect(master.props('peaks')[0]).toBeCloseTo(Math.hypot(0.3, 0.15, 0.1))

    await button('A: Audio Asli').trigger('click')
    expect(kick.props('peaks')).toEqual([0.2, 0.4])
    expect(snare.props('peaks')).toEqual([0.15])
    expect(bass.props('peaks')).toEqual([0.1])
    expect(missing.props('peaks')).toEqual([])
    expect(master.props('peaks')[0]).toBeCloseTo(Math.hypot(0.2, 0.15, 0.1))

    kickTally.vm.$emit('toggle-solo')
    await nextTick()
    expect(player.toggleTrackSolo).toHaveBeenCalledWith('kick')
    expect(kick.props('dimmed')).toBe(false)
    expect(snare.props('dimmed')).toBe(true)
    expect(master.props('peaks')[0]).toBeCloseTo(0.2)
    kickTally.vm.$emit('toggle-mute')
    await nextTick()
    expect(kick.props('dimmed')).toBe(true)
    expect(master.props('peaks')[0]).toBe(0)
    kickTally.vm.$emit('toggle-mute')
    kickTally.vm.$emit('toggle-solo')
    snareTally.vm.$emit('toggle-solo')
    await nextTick()
    expect(snare.props('dimmed')).toBe(false)
    expect(master.props('peaks')[0]).toBeCloseTo(0.15)

    master.vm.$emit('seek', 45)
    kick.vm.$emit('seek', 12)
    await nextTick()
    expect(player.seek.mock.calls).toEqual([[45], [12]])
    expect(snare.props('currentTimeSec')).toBe(12)
    const pan = wrapper.findAll('input[title^="Pan:"]')[1]
    await pan.setValue(0.4)
    expect(player.setTrackPan).toHaveBeenLastCalledWith('snare', 0.4)
    expect(pan.attributes('title')).toContain('R 40%')
    await pan.trigger('dblclick')
    expect(player.setTrackPan).toHaveBeenLastCalledWith('snare', 0)
    expect(pan.element.value).toBe('0')
    const snareVolume = wrapper.findAll('input[title="Stem Channel Volume"]')[1]
    await snareVolume.setValue(0.65)
    expect(player.setTrackVolume).toHaveBeenCalledWith('snare', 0.65)
    expect(wrapper.text()).toContain('65%')
    expect(master.props('peaks')[0]).toBeCloseTo(0.15 * 0.65)
  })
})
