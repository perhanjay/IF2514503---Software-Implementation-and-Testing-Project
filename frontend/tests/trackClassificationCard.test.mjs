import axios from 'axios'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TrackClassificationCard from '../src/components/TrackClassificationCard.vue'
import { useStemAudioPlayer } from '../src/composables/useStemAudioPlayer.js'

vi.mock('axios', () => ({ default: { get: vi.fn() } }))

const stem = { id: 'snare', fileName: 'snare.wav', sessionId: 'classification-room' }
const cards = []

function open(track = {}, props = {}) {
  const card = mount(TrackClassificationCard, { props: { track: { ...stem, ...track }, ...props } })
  cards.push(card)
  return card
}

function button(card, label) {
  return card.findAll('button').find((control) => control.text() === label)
}

afterEach(() => {
  cards.splice(0).forEach((card) => card.unmount())
  const player = useStemAudioPlayer()
  if (player.currentPlayingTrackId.value !== null) player.stop()
  player.invalidateCache()
  axios.get.mockReset()
  vi.restoreAllMocks()
})

describe('track classification', () => {
  it.each([
    ['waveform confidence takes precedence, including zero', {
      waveformPeaksJson: { confidence: 0 },
      confidenceScore: 98,
      confidence: 99,
      detectedLabel: 'Drums: Snare',
    }, 0, true],
    ['a fractional confidence rounds to the review threshold', { confidenceScore: 0.799 }, 80, false],
    ['a percentage from legacy metadata stays on the 100-point scale', {
      waveformPeaksJson: { confidence: null },
      confidenceScore: null,
      confidence: 79.4,
    }, 79, true],
    ['a legacy detection without confidence still identifies the instrument', {
      detectedLabel: 'Drums: Snare',
      confidence: null,
    }, 92, false],
    ['a track without classification needs review', {}, 50, true],
  ])('shows the right confidence when %s', (_description, track, score, needsReview) => {
    const card = open(track)
    expect(card.text().match(/\d+%/)?.[0]).toBe(`${score}%`)
    expect(card.text().includes('Perlu Peninjauan')).toBe(needsReview)
  })

  it('discards a draft without losing a classification received while the editor is open', async () => {
    const card = open()
    const category = () => card.get('button[aria-label="Pilih kategori instrumen"]')
    expect(card.text()).toContain('Belum Diberi Label')

    await button(card, 'Ubah').trigger('click')
    expect(category().text()).toBe('Other')
    await category().trigger('click')
    await card.findAll('[role="option"]').find((option) => option.text() === 'Bass').trigger('click')
    await card.setProps({ track: { ...stem, instrumentLabel: 'Drums: Snare' } })
    expect(category().text()).toBe('Bass')

    await button(card, 'Batal').trigger('click')
    expect(card.find('[aria-label="Pilih kategori instrumen"]').exists()).toBe(false)
    expect(card.text()).toContain('Drums: Snare')
    expect(card.emitted('update-label')).toBeUndefined()
    await card.setProps({ track: { ...stem, detectedLabel: 'Drums: Toms' } })
    await button(card, 'Ubah').trigger('click')
    expect(category().text()).toBe('Drums: Toms')
  })

  it('uses the generic microphone pair type when older data omits the type', async () => {
    const card = open({}, {
      pairedTrack: { id: 'snare-bottom', fileName: 'snare-bottom.wav' },
      pairInfo: { id: 'pair-15' },
    })

    expect(card.text()).toContain('Dipasangkan: snare-bottom.wav')
    expect(card.text()).toContain('Tipe: MIC_PAIR')
    await card.get('button[aria-label="Lepas Pasangan (Unpair)"]').trigger('click')
    expect(card.emitted('unpair')).toEqual([['pair-15']])
  })

  it('keeps a loading or failed preview scoped to the active stem', async () => {
    let audio
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function () {
      audio = this
      this.dispatchEvent(new Event('playing'))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () {
      this.dispatchEvent(new Event('pause'))
    })
    let resolveSources
    axios.get.mockImplementationOnce(() => new Promise((resolve) => { resolveSources = resolve }))

    const card = open()
    const other = open({ id: 'kick', fileName: 'kick.wav' })
    const play = card.get('button[aria-label="Play stem snare.wav"]')
    const range = () => card.get('[aria-label="Navigasi waktu stem"]')

    await play.trigger('click')
    expect(axios.get).toHaveBeenCalledWith('/api/v1/sessions/classification-room/audio-sources', {
      params: { _t: expect.any(Number) },
    })
    expect(play.element.disabled).toBe(true)
    expect(other.get('button[aria-label="Play stem kick.wav"]').element.disabled).toBe(false)
    expect(range().attributes('max')).toBe('1')

    resolveSources({ data: { tracks: [{ id: stem.id, rawAudioUrl: '/snare-preview.mp3' }] } })
    await flushPromises()
    expect(play.element.disabled).toBe(false)
    expect(card.text()).toContain('Playing')
    expect(audio.getAttribute('src')).toBe('/snare-preview.mp3')
    Object.defineProperty(audio, 'duration', { configurable: true, value: 3.5 })
    audio.dispatchEvent(new Event('loadedmetadata'))
    await nextTick()
    expect(range().attributes('max')).toBe('3.5')

    audio.dispatchEvent(new Event('error'))
    await nextTick()
    expect(card.text()).toContain('Gagal memuat streaming audio stem.')
    expect(other.text()).not.toContain('Gagal memuat streaming audio stem.')
    expect(card.text()).toContain('Paused')
    await card.get('[aria-label="Tutup Pemutar Stem"]').trigger('click')
    expect(card.find('[aria-label="Navigasi waktu stem"]').exists()).toBe(false)
    expect(card.text()).not.toContain('Gagal memuat streaming audio stem.')
  })
})
