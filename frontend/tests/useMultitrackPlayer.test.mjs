import { createApp } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useMultitrackPlayer } from '../src/composables/useMultitrackPlayer.js'

function audioParam(initialValue = 0) {
  return {
    value: initialValue,
    setValueAtTime: vi.fn(function (value) { this.value = value }),
    linearRampToValueAtTime: vi.fn(function (value) { this.value = value }),
    setTargetAtTime: vi.fn(function (value) { this.value = value }),
    cancelScheduledValues: vi.fn(),
  }
}

function audioNode() {
  return { connect: vi.fn(), disconnect: vi.fn() }
}

function makeAudioContext() {
  const sources = []
  const analysers = []
  const context = {
    currentTime: 0,
    state: 'running',
    destination: audioNode(),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => { context.state = 'closed' }),
    decodeAudioData: vi.fn(async () => ({
      duration: 1,
      length: 16,
      sampleRate: 16,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(16).fill(0.25),
    })),
    createGain: vi.fn(() => ({ ...audioNode(), gain: audioParam(1) })),
    createChannelSplitter: vi.fn(() => audioNode()),
    createChannelMerger: vi.fn(() => audioNode()),
    createAnalyser: vi.fn(() => {
      const analyser = {
        ...audioNode(),
        fftSize: 0,
        smoothingTimeConstant: 0,
        getFloatTimeDomainData: vi.fn((buffer) => buffer.fill(0.1)),
      }
      analysers.push(analyser)
      return analyser
    }),
    createStereoPanner: vi.fn(() => ({ ...audioNode(), pan: audioParam(0) })),
    createBufferSource: vi.fn(() => {
      const source = { ...audioNode(), buffer: null, start: vi.fn(), stop: vi.fn() }
      sources.push(source)
      return source
    }),
  }
  return { context, sources, analysers }
}

describe('useMultitrackPlayer lifecycle', () => {
  const originalAudioContext = window.AudioContext

  afterEach(() => {
    window.AudioContext = originalAudioContext
    vi.unstubAllGlobals()
  })

  it('stops source nodes, cancels telemetry, and closes AudioContext on component unmount', async () => {
    const { context, sources } = makeAudioContext()
    window.AudioContext = class MockAudioContext {
      constructor() { return context }
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })))
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 17))
    const cancelFrame = vi.fn()
    vi.stubGlobal('cancelAnimationFrame', cancelFrame)

    let player
    const app = createApp({
      setup() {
        player = useMultitrackPlayer()
        return () => null
      },
    })
    app.mount(document.createElement('div'))

    await player.loadSessionAudio([{
      id: 'track-1',
      name: 'Kick',
      rawAudioUrl: '/raw.wav',
      repairedAudioUrl: '/fixed.wav',
    }])
    player.play()

    expect(player.isPlaying.value).toBe(true)
    expect(sources).toHaveLength(2)
    app.unmount()

    expect(sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true)
    expect(cancelFrame).toHaveBeenCalledWith(17)
    expect(context.close).toHaveBeenCalledOnce()
    expect(player.isInitialized.value).toBe(false)
  })

  it('crossfades between raw and repaired sources and leaves playback stopped when source start fails', async () => {
    const { context, sources } = makeAudioContext()
    window.AudioContext = class MockAudioContext {
      constructor() { return context }
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })))
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 17))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    let player
    const app = createApp({
      setup() {
        player = useMultitrackPlayer()
        return () => null
      },
    })
    app.mount(document.createElement('div'))

    await player.loadSessionAudio([{
      id: 'track-ab',
      name: 'Piano',
      rawAudioUrl: '/raw.wav',
      repairedAudioUrl: '/fixed.wav',
    }])
    player.play()
    const track = player.tracks.value[0]
    expect(track.nodes.gainA.gain.value).toBe(0)
    expect(track.nodes.gainB.gain.value).toBe(1)

    player.setPlaybackMode('A')
    expect(track.nodes.gainA.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 0.005)
    expect(track.nodes.gainB.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 0.005)
    player.setPlaybackMode('B')
    expect(track.nodes.gainA.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 0.005)
    expect(track.nodes.gainB.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, 0.005)

    const playbackError = new Error('audio device rejected playback')
    player.pause()
    context.createBufferSource = vi.fn(() => ({ ...audioNode(), buffer: null, start: vi.fn(() => { throw playbackError }), stop: vi.fn() }))
    expect(() => player.play()).toThrow(playbackError)
    expect(player.isPlaying.value).toBe(false)

    app.unmount()
  })

  it('fetches and decodes multiple tracks concurrently while preserving track order and progress', async () => {
    const { context } = makeAudioContext()
    window.AudioContext = class MockAudioContext {
      constructor() { return context }
    }

    let inFlight = 0
    let maxInFlight = 0
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, url.includes('1') ? 15 : 5))
      inFlight -= 1
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) }
    }))

    let player
    const app = createApp({
      setup() {
        player = useMultitrackPlayer()
        return () => null
      },
    })
    app.mount(document.createElement('div'))

    await player.loadSessionAudio([
      { id: 't1', name: 'Kick', rawAudioUrl: '/1-raw.wav', repairedAudioUrl: '/1-fixed.wav' },
      { id: 't2', name: 'Snare', rawAudioUrl: '/2-raw.wav', repairedAudioUrl: '/2-fixed.wav' },
      { id: 't3', name: 'Bass', rawAudioUrl: '/3-raw.wav', repairedAudioUrl: null },
    ])

    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(player.tracks.value.map((t) => t.id)).toEqual(['t1', 't2', 't3'])
    expect(player.tracks.value[2].hasRepairedAudio).toBe(false)
    expect(player.loadingProgress.value).toBe(100)

    app.unmount()
  })

  it('prefers lightweight rawPreviewUrl and repairedPreviewUrl when provided', async () => {
    const { context } = makeAudioContext()
    window.AudioContext = class MockAudioContext {
      constructor() { return context }
    }
    const fetchedUrls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      fetchedUrls.push(url)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) }
    }))

    let player
    const app = createApp({
      setup() {
        player = useMultitrackPlayer()
        return () => null
      },
    })
    app.mount(document.createElement('div'))

    await player.loadSessionAudio([
      {
        id: 't1',
        name: 'Lead',
        rawAudioUrl: '/lossless-raw.flac',
        repairedAudioUrl: '/lossless-fixed.flac',
        rawPreviewUrl: '/preview-raw.mp3',
        repairedPreviewUrl: '/preview-fixed.mp3',
      },
    ])

    expect(fetchedUrls).toEqual(['/preview-raw.mp3', '/preview-fixed.mp3'])
    expect(player.tracks.value[0].rawPreviewUrl).toBe('/preview-raw.mp3')
    expect(player.tracks.value[0].repairedPreviewUrl).toBe('/preview-fixed.mp3')

    app.unmount()
  })
})
