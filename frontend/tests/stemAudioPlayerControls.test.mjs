import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('axios', () => ({ default: { get: vi.fn() } }))

const kick = { id: 'kick', sessionId: 'room-a', durationSec: 4 }
const snare = { id: 'snare', sessionId: 'room-a' }
const bass = { id: 'bass', sessionId: 'room-b', rawAudioUrl: '/track-bass.wav' }

function mockMediaElement() {
  return {
    currentTime: 0,
    duration: NaN,
    volume: 1,
    play: vi.fn(async function () { this.onplaying() }),
    pause: vi.fn(function () { this.onpause() }),
  }
}

describe('stem audio player controls', () => {
  let player
  let audio
  let createAudio
  let useStemAudioPlayer

  beforeEach(async () => {
    vi.resetModules()
    axios.get.mockReset()
    audio = mockMediaElement()
    createAudio = vi.fn(function () { return audio })
    vi.stubGlobal('Audio', createAudio)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const stemPlayerModule = await import('../src/composables/useStemAudioPlayer.js')
    useStemAudioPlayer = stemPlayerModule.useStemAudioPlayer
    player = useStemAudioPlayer()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shares playback state and mirrors media events across stem cards', async () => {
    const otherCard = useStemAudioPlayer()
    axios.get.mockResolvedValue({ data: { tracks: [{
      id: kick.id,
      rawAudioUrl: '/raw-kick.wav',
      repairedAudioUrl: '/fixed-kick.wav',
    }] } })

    await player.togglePlay('room-explicit', kick)

    expect(axios.get).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/room-explicit/audio-sources', {
      params: { _t: expect.any(Number) },
    })
    expect(audio.preload).toBe('metadata')
    expect(audio.src).toBe('/raw-kick.wav')
    expect(otherCard.currentPlayingTrackId.value).toBe('kick')
    expect(otherCard.isPlaying.value).toBe(true)
    expect(otherCard.duration.value).toBe(4)

    audio.onwaiting()
    expect(player.isLoading.value).toBe(true)
    audio.onloadedmetadata()
    expect(player.duration.value).toBe(4)
    expect(player.isLoading.value).toBe(false)
    audio.duration = 6.5
    audio.onloadedmetadata()
    expect(player.duration.value).toBe(6.5)
    audio.currentTime = 2.3
    audio.ontimeupdate()
    expect(otherCard.currentTime.value).toBe(2.3)

    await otherCard.togglePlay('room-explicit', kick)
    expect(player.isPlaying.value).toBe(false)
    expect(audio.currentTime).toBe(2.3)
    await player.togglePlay('room-explicit', kick)
    expect(player.isPlaying.value).toBe(true)
    expect(audio.currentTime).toBe(2.3)
    expect(axios.get).toHaveBeenCalledOnce()
    expect(createAudio).toHaveBeenCalledOnce()

    audio.onended()
    expect(otherCard.isPlaying.value).toBe(false)
    expect(otherCard.currentTime.value).toBe(0)
    expect(audio.currentTime).toBe(0)
  })

  it('reuses a session lookup, falls back to available URLs, and refreshes invalidated sessions', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { tracks: [
        { id: kick.id, rawAudioUrl: '/raw-kick.wav' },
        { id: snare.id, repairedAudioUrl: '/fixed-snare.wav' },
      ] } })
      .mockResolvedValueOnce({ data: {} })
      .mockResolvedValueOnce({ data: { tracks: [{ id: kick.id, rawAudioUrl: '/fresh-kick.wav' }] } })
      .mockResolvedValueOnce({ data: { tracks: [{ id: kick.id, rawAudioUrl: '/renewed-kick.wav' }] } })
      .mockResolvedValueOnce({ data: { tracks: [{ id: bass.id, rawAudioUrl: '/fresh-bass.wav' }] } })

    await player.togglePlay(null, kick)
    expect(audio.src).toBe('/raw-kick.wav')
    await player.togglePlay(null, snare)
    expect(audio.src).toBe('/fixed-snare.wav')
    expect(player.duration.value).toBe(0)
    expect(axios.get).toHaveBeenCalledOnce()
    await player.togglePlay(null, bass)
    expect(audio.src).toBe('/track-bass.wav')

    player.invalidateCache('room-a')
    await player.togglePlay(null, kick)
    expect(audio.src).toBe('/fresh-kick.wav')
    await player.togglePlay(null, bass)
    expect(audio.src).toBe('/track-bass.wav')
    expect(axios.get).toHaveBeenCalledTimes(3)

    player.invalidateCache()
    await player.togglePlay(null, kick)
    expect(audio.src).toBe('/renewed-kick.wav')
    await player.togglePlay(null, bass)
    expect(audio.src).toBe('/fresh-bass.wav')
    expect(axios.get.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/sessions/room-a/audio-sources',
      '/api/v1/sessions/room-b/audio-sources',
      '/api/v1/sessions/room-a/audio-sources',
      '/api/v1/sessions/room-a/audio-sources',
      '/api/v1/sessions/room-b/audio-sources',
    ])
  })

  it('clamps seeking, nudging and volume and clears playback on cleanup', async () => {
    axios.get.mockResolvedValue({ data: { tracks: [{ id: kick.id, rawAudioUrl: '/kick.wav' }] } })

    player.seek(2)
    expect(player.currentTime.value).toBe(1)
    player.nudge(-2)
    expect(audio.currentTime).toBe(0)
    player.setVolume(3)
    expect(player.volume.value).toBe(1)
    player.setVolume(-0.1)
    expect(audio.volume).toBe(0)
    player.setVolume(0.4)

    await player.togglePlay(null, kick)
    expect(audio.volume).toBe(0.4)
    player.seek(10)
    expect(audio.currentTime).toBe(4)
    player.nudge(-0.5)
    expect(player.currentTime.value).toBe(3.5)
    player.nudge(4)
    expect(audio.currentTime).toBe(4)
    player.seek(-1)
    expect(player.currentTime.value).toBe(0)
    player.seek(1.3)
    player.pause()
    expect(player.isPlaying.value).toBe(false)
    expect(player.currentTime.value).toBe(1.3)
    player.cleanup()
    expect(player.currentPlayingTrackId.value).toBeNull()
    expect(player.currentTime.value).toBe(0)
    expect(audio.currentTime).toBe(0)
    expect(player.audioError.value).toBeNull()
  })

  it('shows a rejected resume and a media error, then recovers playback', async () => {
    axios.get.mockResolvedValue({ data: { tracks: [{ id: kick.id, rawAudioUrl: '/kick.wav' }] } })
    await player.togglePlay(null, kick)
    player.pause()

    audio.play.mockRejectedValueOnce(new Error('Audio device unavailable'))
    await player.togglePlay(null, kick)
    expect(player.audioError.value).toBe('Tidak dapat memutar audio: Audio device unavailable')
    expect(player.isPlaying.value).toBe(false)

    audio.play.mockRejectedValueOnce({})
    await player.togglePlay(null, kick)
    expect(player.audioError.value).toBe('Tidak dapat memutar audio: Error')
    await player.togglePlay(null, kick)
    expect(player.audioError.value).toBeNull()
    expect(player.isPlaying.value).toBe(true)
    audio.onwaiting()
    audio.onerror()
    expect(player.audioError.value).toBe('Gagal memuat streaming audio stem.')
    expect(player.isLoading.value).toBe(false)
    expect(player.isPlaying.value).toBe(false)
    player.stop()
    expect(player.audioError.value).toBeNull()
  })

  it('reports missing session IDs and missing audio URLs without playing a source', async () => {
    axios.get.mockResolvedValue({ data: { tracks: [{ id: 'another-stem', rawAudioUrl: '/other.wav' }] } })
    await player.togglePlay(null, { id: 'orphan' })
    expect(player.audioError.value).toBe('ID Sesi tidak ditemukan untuk stem ini.')
    expect(axios.get).not.toHaveBeenCalled()

    await player.togglePlay(null, kick)
    expect(player.audioError.value).toBe('URL streaming audio tidak tersedia untuk stem ini.')
    expect(player.isLoading.value).toBe(false)
    expect(audio.play).not.toHaveBeenCalled()
  })

  it.each([
    ['the API error', { response: { data: { error: 'Lisensi ditolak' } }, message: 'Request failed' }, 'Lisensi ditolak'],
    ['the network error', new Error('Network reset'), 'Network reset'],
    ['the fallback message', {}, 'Gagal memuat stem audio'],
  ])('displays %s and clears loading after a rejected source lookup', async (_label, error, message) => {
    axios.get.mockRejectedValueOnce(error)
    await player.togglePlay(null, kick)
    expect(player.audioError.value).toBe(message)
    expect(player.isLoading.value).toBe(false)
    expect(player.isPlaying.value).toBe(false)
    expect(audio.play).not.toHaveBeenCalled()
  })

  it('exposes safe controls when audio is used outside a browser', async () => {
    vi.stubGlobal('window', undefined)
    await player.togglePlay(null, kick)
    player.seek(3)
    player.nudge(1)
    player.setVolume(0.5)
    player.pause()
    player.stop()

    expect(createAudio).not.toHaveBeenCalled()
    expect(axios.get).not.toHaveBeenCalled()
    expect(player.volume.value).toBe(0.5)
    expect(player.currentTime.value).toBe(0)
    expect(player.currentPlayingTrackId.value).toBeNull()
    expect(player.isPlaying.value).toBe(false)
  })

  it('formats valid times to tenths and clears invalid or negative times', () => {
    expect(player.formatTime(62.76)).toBe('01:02.7')
    expect(player.formatTime(NaN)).toBe('00:00.0')
    expect(player.formatTime(-1)).toBe('00:00.0')
  })
})
