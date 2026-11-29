import { createApp, nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import LedPeakMeter from '../src/components/audio/LedPeakMeter.vue'
import SessionTransportBar from '../src/components/audio/SessionTransportBar.vue'
import TrackTallyButtons from '../src/components/audio/TrackTallyButtons.vue'

function mount(component, props = {}) {
  const host = document.createElement('div')
  const app = createApp(component, props)
  app.mount(host)
  return {
    host,
    unmount: () => app.unmount(),
  }
}

describe('TrackTallyButtons component', () => {
  it('toggles mute and solo state and emits track-specific values', async () => {
    const events = []
    const { host, unmount } = mount(TrackTallyButtons, {
      trackId: 'track-42',
      onToggleMute: (payload) => events.push(['mute', payload]),
      onToggleSolo: (payload) => events.push(['solo', payload]),
    })

    const [mute, solo] = host.querySelectorAll('button')
    expect(mute.getAttribute('aria-pressed')).toBe('false')
    expect(solo.getAttribute('aria-pressed')).toBe('false')

    mute.click()
    solo.click()
    await nextTick()
    expect(mute.getAttribute('aria-pressed')).toBe('true')
    expect(solo.getAttribute('aria-pressed')).toBe('true')
    expect(events).toEqual([
      ['mute', { trackId: 'track-42', muted: true }],
      ['solo', { trackId: 'track-42', solo: true }],
    ])

    mute.click()
    solo.click()
    await nextTick()
    expect(mute.getAttribute('aria-pressed')).toBe('false')
    expect(solo.getAttribute('aria-pressed')).toBe('false')
    expect(events.slice(2)).toEqual([
      ['mute', { trackId: 'track-42', muted: false }],
      ['solo', { trackId: 'track-42', solo: false }],
    ])
    unmount()
  })

  it('respects initial mute and solo props', () => {
    const { host, unmount } = mount(TrackTallyButtons, {
      trackId: 7,
      initialMuted: true,
      initialSolo: true,
    })
    const [mute, solo] = host.querySelectorAll('button')

    expect(mute.getAttribute('aria-pressed')).toBe('true')
    expect(solo.getAttribute('aria-pressed')).toBe('true')
    expect(mute.title).toBe('Buka Mute Trek')
    expect(solo.title).toBe('Matikan Solo Trek')
    unmount()
  })
})

describe('SessionTransportBar component', () => {
  it('renders fallback sample format and zero track counts', () => {
    const { host, unmount } = mount(SessionTransportBar, { session: {} })

    expect(host.textContent).toContain('48.0 kHz')
    expect(host.textContent).toContain('24-bit')
    expect(host.textContent).toContain('0Stems')
    expect(host.textContent).toContain('(0 Stereo, 0 Mono)')
    unmount()
  })

  it('counts mono and stereo tracks and formats first-track metadata', () => {
    const { host, unmount } = mount(SessionTransportBar, {
      session: {
        tracks: [
          { isStereo: true, sampleRate: 44100, bitDepth: 16 },
          { isStereo: true },
          { isStereo: false },
        ],
      },
    })

    expect(host.textContent).toContain('44.1 kHz')
    expect(host.textContent).toContain('16-bit')
    expect(host.textContent).toContain('3Stems')
    expect(host.textContent).toContain('(2 Stereo, 1 Mono)')
    unmount()
  })
})

describe('LedPeakMeter component', () => {
  it('renders ten calibrated segments and default accessible level', () => {
    const { host, unmount } = mount(LedPeakMeter)
    const meter = host.querySelector('[role="meter"]')
    const segments = host.querySelectorAll('[title$="dBFS"]')

    expect(meter.getAttribute('aria-valuenow')).toBe('-60')
    expect(meter.getAttribute('aria-label')).toBe('True Peak Level: - dBFS')
    expect(segments).toHaveLength(10)
    expect(segments[0].title).toBe('-36 dBFS')
    expect(segments[9].title).toBe('0 dBFS')
    unmount()
  })

  it('lights calibrated safe, caution, and clipped segments from the level props', () => {
    const { host, unmount } = mount(LedPeakMeter, { value: -1.5, isClipped: true })
    const meter = host.querySelector('[role="meter"]')
    const segments = [...host.querySelectorAll('[title$="dBFS"]')]

    expect(meter.getAttribute('aria-valuenow')).toBe('-1.5')
    expect(meter.getAttribute('aria-label')).toBe('True Peak Level: -1.5 dBFS')
    expect(segments[0].className).toContain('bg-[#22c55e]')
    expect(segments[7].className).toContain('bg-[#ffda40]')
    expect(segments[8].className).toContain('bg-[#d4d4d0]/75')
    expect(segments[9].className).toContain('bg-[#ef4444]')
    unmount()
  })
})
