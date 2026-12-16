import { flushPromises, mount, shallowMount } from '@vue/test-utils'
import axios from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MultitrackAuditionPanel from '../src/components/audio/MultitrackAuditionPanel.vue'
import { useMultitrackPlayer } from '../src/composables/useMultitrackPlayer.js'

function audioNode() {
  return { connect: vi.fn(), stop: vi.fn() }
}

function audioParam(value) {
  function setValue(target) { this.value = target }
  return {
    value,
    setValueAtTime: vi.fn(setValue),
    linearRampToValueAtTime: vi.fn(setValue),
    setTargetAtTime: vi.fn(setValue),
    cancelScheduledValues: vi.fn(),
  }
}

function audioBuffer(duration, amplitude) {
  const sampleRate = 48_000
  const length = duration * sampleRate
  return {
    duration,
    length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => new Float32Array(length).fill(amplitude),
  }
}

function setupBrowserAudio({ supportsPan = true, prefixedContext = false } = {}) {
  const gains = []
  const analysers = []
  const frames = new Map()
  let frameId = 0
  const context = {
    currentTime: 12,
    state: 'running',
    destination: audioNode(),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => { context.state = 'closed' }),
    decodeAudioData: vi.fn(async (encoded) => audioBuffer(encoded.byteLength / 2, 0.25)),
    createBufferSource: vi.fn(() => ({ ...audioNode(), start: vi.fn() })),
    createChannelSplitter: vi.fn(audioNode),
    createChannelMerger: vi.fn(audioNode),
    createGain: vi.fn(() => {
      const gain = { ...audioNode(), gain: audioParam(1) }
      gains.push(gain)
      return gain
    }),
    createAnalyser: vi.fn(() => {
      const analyser = {
        ...audioNode(),
        amplitude: 0,
        getFloatTimeDomainData: vi.fn(function (output) {
          output.fill(0)
          output[2] = this.amplitude
        }),
      }
      analysers.push(analyser)
      return analyser
    }),
  }
  if (supportsPan) context.createStereoPanner = vi.fn(() => ({ ...audioNode(), pan: audioParam(0) }))
  const AudioContext = vi.fn(function () { return context })
  vi.stubGlobal('AudioContext', prefixedContext ? undefined : AudioContext)
  if (prefixedContext) vi.stubGlobal('webkitAudioContext', AudioContext)
  const fetch = vi.fn(async () => ({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback) => {
    frames.set(++frameId, callback)
    return frameId
  }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id) => frames.delete(id)))

  function advanceAudioClock(time) {
    context.currentTime = time
    const pendingFrames = [...frames.values()]
    frames.clear()
    for (const callback of pendingFrames) callback()
  }
  return { context, gains, analysers, fetch, frames, advanceAudioClock }
}

const kick = { id: 'kick', fileName: 'kick.wav', rawAudioUrl: '/kick.wav', instrumentLabel: 'Kick' }
const snare = { id: 'snare', name: 'Snare', rawAudioUrl: '/snare.wav', detectedLabel: 'Snare' }
const bass = { id: 'bass', rawAudioUrl: '/bass.wav', label: 'Bass' }

describe('multitrack mixer controls', () => {
  let wrapper

  function mountPlayer() {
    let player
    wrapper = mount({
      setup() {
        player = useMultitrackPlayer()
        return () => null
      },
    })
    return player
  }

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(['HTTP 404', 'decode error'])('plays the repaired master in Studio when the preview fails with %s', async (failure) => {
    const { context, fetch } = setupBrowserAudio()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const repairedPreviewUrl = '/kick-fixed.mp3'
    const repairedAudioUrl = '/kick-fixed.flac'
    const audioSources = vi.spyOn(axios, 'get').mockResolvedValue({
      data: { tracks: [{ ...kick, repairedPreviewUrl, repairedAudioUrl }] },
    })
    const original = new ArrayBuffer(8)
    const brokenPreview = new ArrayBuffer(8)
    const master = new ArrayBuffer(8)
    const originalAudio = audioBuffer(1, 0.25)
    const repairedAudio = audioBuffer(1, 0.75)
    fetch.mockImplementation(async (url) => {
      if (url === repairedPreviewUrl && failure === 'HTTP 404') {
        return { ok: false, status: 404, statusText: 'Not Found' }
      }
      const encoded = { [kick.rawAudioUrl]: original, [repairedPreviewUrl]: brokenPreview, [repairedAudioUrl]: master }[url]
      return { ok: true, arrayBuffer: async () => encoded }
    })
    context.decodeAudioData.mockImplementation(async (encoded) => {
      if (encoded === original) return originalAudio
      if (encoded === master) return repairedAudio
      throw new Error('Cannot decode preview')
    })

    wrapper = shallowMount(MultitrackAuditionPanel, { props: { session: { id: 'mix', status: 'REPAIRED' } } })
    await flushPromises()
    const button = (label) => wrapper.findAll('button').find((item) => item.text().includes(label))
    await button('A: Audio Asli').trigger('click')
    await wrapper.get('button[title="Putar Semua Trek (Spasi)"]').trigger('click')
    await button('B: Hasil Perbaikan').trigger('click')

    const [sourceA, sourceB] = context.createBufferSource.mock.results.map(({ value }) => value)
    expect(sourceB.buffer.getChannelData(0)[0]).toBe(0.75)
    expect(sourceB.start).toHaveBeenCalledExactlyOnceWith(12, 0)
    expect(sourceB.connect.mock.calls[0][0].gain.value).toBe(1)
    expect(sourceA.buffer.getChannelData(0)[0]).toBe(0.25)
    expect(sourceA.connect.mock.calls[0][0].gain.value).toBe(0)
    expect(button('B: Hasil Perbaikan').attributes('aria-pressed')).toBe('true')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([kick.rawAudioUrl, repairedPreviewUrl, repairedAudioUrl])
    expect(audioSources).toHaveBeenCalledWith('/api/v1/sessions/mix/audio-sources', expect.any(Object))
  })

  it('applies stored channel settings and coordinates mute, solo, pan and gain updates during playback', async () => {
    const { context, gains, fetch } = setupBrowserAudio()
    const player = mountPlayer()
    player.play()
    player.pause()
    await player.loadSessionAudio()
    await player.loadSessionAudio([])
    expect(context.createGain).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    player.setMasterVolume(9)
    player.togglePlaybackMode()

    await player.loadSessionAudio([kick, snare, bass])
    const [kickChannel, snareChannel, bassChannel] = player.tracks.value
    const masterGain = gains.find((gain) => gain.connect.mock.calls.some(([target]) => target === context.destination))
    expect(masterGain.gain.value).toBe(1.5)
    player.setTrackVolume('kick', 3)
    player.setTrackPan('bass', -3)
    player.toggleTrackMute('snare')
    player.toggleTrackSolo('kick')
    player.setPlaybackMode('B')
    player.setPlaybackMode('A')

    player.play()
    expect(kickChannel.nodes.gainA.gain.value).toBe(1)
    expect(kickChannel.nodes.gainB.gain.value).toBe(0)
    expect(kickChannel.nodes.chGain.gain.value).toBe(1.5)
    expect(bassChannel.nodes.panner.pan.value).toBe(-1)
    const channelGains = () => [kickChannel, snareChannel, bassChannel].map((track) => track.nodes.soloMuteGain.gain.value)
    expect(channelGains()).toEqual([1, 0, 0])

    player.toggleTrackSolo('snare')
    expect(channelGains()).toEqual([1, 0, 0])
    player.toggleTrackMute('snare')
    expect(channelGains()).toEqual([1, 1, 0])
    player.toggleTrackSolo('kick')
    expect(channelGains()).toEqual([0, 1, 0])
    player.toggleTrackSolo('snare')
    expect(channelGains()).toEqual([1, 1, 1])

    player.setTrackVolume('kick', -2)
    player.setTrackPan('bass', 3)
    player.setMasterVolume(0.75)
    expect(kickChannel.nodes.chGain.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 12, 0.01)
    expect(bassChannel.nodes.panner.pan.setTargetAtTime).toHaveBeenLastCalledWith(1, 12, 0.01)
    expect(masterGain.gain.setTargetAtTime).toHaveBeenLastCalledWith(0.75, 12, 0.01)
    player.setTrackVolume('removed', 0)
    player.setTrackPan('removed', 1)
    player.toggleTrackMute('removed')
    player.toggleTrackSolo('removed')
    expect(channelGains()).toEqual([1, 1, 1])

    player.setPlaybackMode('A')
    expect(kickChannel.nodes.gainA.gain.linearRampToValueAtTime).not.toHaveBeenCalled()
    player.togglePlaybackMode()
    expect(kickChannel.nodes.gainA.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 12.005)
    expect(kickChannel.nodes.gainB.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 12.005)
  })

  it('routes stereo and summed mono through the master and supports a suspended context without a panner', async () => {
    const { context, gains } = setupBrowserAudio({ supportsPan: false, prefixedContext: true })
    context.state = 'suspended'
    const player = mountPlayer()
    player.toggleMonoCheck()
    expect(player.isMonoCheck.value).toBe(true)
    player.toggleMonoCheck()

    await player.loadSessionAudio([kick])
    expect(context.resume).toHaveBeenCalled()
    const [masterBus, monoSum, stereoPath, monoPath, masterGain] = gains
    const splitter = context.createChannelSplitter.mock.results[0].value
    const merger = context.createChannelMerger.mock.results[0].value
    expect(masterBus.connect).toHaveBeenCalledWith(stereoPath)
    expect(masterBus.connect).toHaveBeenCalledWith(splitter)
    expect(splitter.connect.mock.calls).toEqual([[monoSum, 0], [monoSum, 1]])
    expect(monoSum.gain.value).toBe(0.5)
    expect(monoSum.connect.mock.calls).toEqual([[merger, 0, 0], [merger, 0, 1]])
    expect(merger.connect).toHaveBeenCalledWith(monoPath)
    expect(stereoPath.connect).toHaveBeenCalledWith(masterGain)
    expect(monoPath.connect).toHaveBeenCalledWith(masterGain)
    player.toggleMonoCheck()
    expect(stereoPath.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 12.008)
    expect(monoPath.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, 12.008)
    player.toggleMonoCheck()
    expect(stereoPath.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, 12.008)
    expect(monoPath.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 12.008)

    player.play()
    expect(context.resume.mock.calls.length).toBeGreaterThan(1)
    const { nodes } = player.tracks.value[0]
    expect(nodes.panner).toBeNull()
    expect(nodes.chGain.connect).toHaveBeenCalledWith(nodes.soloMuteGain)
    player.setTrackPan('kick', 0.5)
    expect(player.tracks.value[0].pan).toBe(0.5)
  })

  it('updates stereo telemetry from the audio clock and resets when playback reaches the end', async () => {
    const { analysers, frames, advanceAudioClock } = setupBrowserAudio()
    const player = mountPlayer()
    const left = new Float32Array(4)
    const right = new Float32Array(4)
    expect(player.getGoniometerData(left, right)).toBe(false)
    await player.loadSessionAudio([kick])
    const [leftAnalyser, rightAnalyser] = analysers
    leftAnalyser.amplitude = -0.5
    rightAnalyser.amplitude = 2
    expect(player.getGoniometerData(left, right)).toBe(true)
    expect([...left]).toEqual([0, 0, -0.5, 0])
    expect([...right]).toEqual([0, 0, 2, 0])

    player.seek(1)
    player.play()
    const nodes = player.tracks.value[0].nodes
    expect(nodes.sourceA.start).toHaveBeenCalledExactlyOnceWith(12, 1)
    advanceAudioClock(13)
    expect(player.currentTime.value).toBe(2)
    expect(player.peakLeft.value).toBeCloseTo(-6.0206)
    expect(player.peakRight.value).toBe(3)
    leftAnalyser.amplitude = 0
    rightAnalyser.amplitude = 0.00001
    advanceAudioClock(14)
    expect(player.currentTime.value).toBe(3)
    expect([player.peakLeft.value, player.peakRight.value]).toEqual([-60, -60])

    advanceAudioClock(15)
    expect(player.isPlaying.value).toBe(false)
    expect(player.currentTime.value).toBe(0)
    expect(nodes.sourceA.stop).toHaveBeenCalledOnce()
    expect(nodes.sourceB.stop).toHaveBeenCalledOnce()
    expect(frames.size).toBe(0)
  })

  it('keeps usable streams when a raw download or repaired decode fails and seeks only surviving buffers', async () => {
    const { context, fetch } = setupBrowserAudio()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rawKick = new ArrayBuffer(8)
    const repairedSnare = new ArrayBuffer(8)
    const invalidKickRepair = new ArrayBuffer(8)
    fetch.mockImplementation(async (url) => {
      if (url === '/snare.wav') return { ok: false, status: 403, statusText: 'Forbidden' }
      const buffer = {
        '/kick.wav': rawKick,
        '/kick-fixed.wav': invalidKickRepair,
        '/snare-fixed.wav': repairedSnare,
      }[url]
      return { ok: true, arrayBuffer: async () => buffer }
    })
    context.decodeAudioData.mockImplementation(async (buffer) => {
      if (buffer === rawKick) return audioBuffer(2, 0.5)
      if (buffer === repairedSnare) return audioBuffer(4, 0.25)
      throw new Error('Unsupported encoding')
    })
    const player = mountPlayer()
    await player.loadSessionAudio([
      { ...kick, repairedAudioUrl: '/kick-fixed.wav' },
      { ...snare, repairedAudioUrl: '/snare-fixed.wav' },
      { id: 'unavailable' },
    ])
    const [kickChannel, snareChannel, unavailable] = player.tracks.value
    expect(player.loadError.value).toBeNull()
    expect(player.loadingProgress.value).toBe(100)
    expect(player.duration.value).toBe(4)
    expect(kickChannel.name).toBe('kick.wav')
    expect(kickChannel.label).toBe('Kick')
    expect(kickChannel.hasRepairedAudio).toBe(false)
    expect(kickChannel.repairedBuffer).toBeNull()
    expect(kickChannel.repairedPeaks.every((peak) => peak === 0)).toBe(true)
    expect(kickChannel.isRepairedAudioUnavailable).toBe(true)
    expect(snareChannel.rawBuffer).toBeNull()
    expect(snareChannel.hasRepairedAudio).toBe(true)
    expect(unavailable).toMatchObject({ name: 'Trek Audio', label: 'Other', duration: 0 })
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('repaired buffer'), expect.any(Error))
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('raw buffer'), expect.objectContaining({
      message: expect.stringContaining('403 Forbidden'),
    }))

    player.seek(10)
    expect(player.currentTime.value).toBe(4)
    player.play()
    expect(player.currentTime.value).toBe(0)
    const previousKickNodes = kickChannel.nodes
    expect(previousKickNodes.sourceA.start).toHaveBeenCalledExactlyOnceWith(12, 0)
    expect(previousKickNodes.sourceB.start).not.toHaveBeenCalled()
    previousKickNodes.sourceA.stop.mockImplementation(() => { throw new Error('Source already stopped') })
    player.seek(3)
    expect(previousKickNodes.sourceB.stop).toHaveBeenCalledOnce()
    expect(kickChannel.nodes.sourceA.start).not.toHaveBeenCalled()
    expect(kickChannel.nodes.sourceB.start).not.toHaveBeenCalled()
    expect(snareChannel.nodes.sourceA.start).not.toHaveBeenCalled()
    expect(snareChannel.nodes.sourceB.start).toHaveBeenCalledExactlyOnceWith(12, 3)
    player.seek(-3)
    expect(player.currentTime.value).toBe(0)
    expect(kickChannel.nodes.sourceA.start).toHaveBeenCalledExactlyOnceWith(12, 0)
  })

  it('keeps the latest session and skips the master fallback for an obsolete preview', async () => {
    const { fetch } = setupBrowserAudio()
    let releaseDownload
    const staleDownload = new Promise((resolve) => { releaseDownload = resolve })
    const repairedPreviewUrl = '/obsolete-preview.mp3'
    const repairedAudioUrl = '/obsolete-master.flac'
    fetch.mockImplementation(async (url) => url === repairedPreviewUrl
      ? staleDownload
      : { ok: true, arrayBuffer: async () => new ArrayBuffer(8) })
    const player = mountPlayer()
    const staleLoad = player.loadSessionAudio([{ ...kick, repairedPreviewUrl, repairedAudioUrl }])
    expect(player.isLoading.value).toBe(true)
    await player.loadSessionAudio([snare])
    releaseDownload({ ok: false, status: 404, statusText: 'Not Found' })
    await staleLoad

    expect(fetch).not.toHaveBeenCalledWith(repairedAudioUrl)
    expect(player.tracks.value.map((track) => track.id)).toEqual(['snare'])
    expect(player.duration.value).toBe(4)
    expect(player.loadingProgress.value).toBe(100)
    expect(player.loadError.value).toBeNull()
    expect(player.isLoading.value).toBe(false)
  })

  it.each([
    [new Error('Channel data unavailable'), 'Channel data unavailable'],
    [undefined, 'Gagal memproses berkas audio'],
  ])('clears loading after a waveform processing error and replaces the error on retry (%s)', async (error, message) => {
    const { context } = setupBrowserAudio()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    context.decodeAudioData.mockResolvedValueOnce({
      ...audioBuffer(2, 0.5),
      getChannelData() { throw error ?? {} },
    })
    const player = mountPlayer()
    await player.loadSessionAudio([kick])
    expect(player.loadError.value).toBe(message)
    expect(player.isInitialized.value).toBe(false)
    expect(player.isLoading.value).toBe(false)
    expect(player.tracks.value).toEqual([])

    await player.loadSessionAudio([kick])
    expect(player.loadError.value).toBeNull()
    expect(player.isInitialized.value).toBe(true)
    expect(player.tracks.value[0].id).toBe(kick.id)
  })

  it('clears player state even when the audio device cannot close cleanly', async () => {
    const { context } = setupBrowserAudio()
    const player = mountPlayer()
    await player.loadSessionAudio([kick])
    player.play()
    context.close.mockRejectedValueOnce(new Error('Audio device disconnected'))

    player.dispose()
    await Promise.resolve()
    expect(player.tracks.value).toEqual([])
    expect(player.isInitialized.value).toBe(false)
    expect(player.isPlaying.value).toBe(false)
    expect(player.getGoniometerData(new Float32Array(4), new Float32Array(4))).toBe(false)
    expect(context.close).toHaveBeenCalledOnce()
    player.dispose()
    expect(context.close).toHaveBeenCalledOnce()
  })

  it('replaces active sources on repeated play and handles an already closed device on teardown', async () => {
    const { context } = setupBrowserAudio()
    const player = mountPlayer()
    await player.loadSessionAudio([kick])
    player.play()
    const channel = player.tracks.value[0]
    const firstNodes = channel.nodes
    player.play()

    expect(firstNodes.sourceA.stop).toHaveBeenCalledOnce()
    expect(firstNodes.sourceB.stop).toHaveBeenCalledOnce()
    expect(channel.nodes.sourceA).not.toBe(firstNodes.sourceA)
    expect(channel.nodes.sourceA.start).toHaveBeenCalledExactlyOnceWith(12, 0)
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2)
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)

    context.state = 'closed'
    player.dispose()
    expect(player.isInitialized.value).toBe(false)
    expect(context.close).not.toHaveBeenCalled()
  })
})
