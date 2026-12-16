import { DOMWrapper, enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import DiagnosticTrackCard from '../src/components/DiagnosticTrackCard.vue'
import LedPeakMeter from '../src/components/audio/LedPeakMeter.vue'

enableAutoUnmount(afterEach)

const track = { fileName: 'lead.wav', isStereo: false }
const cleanDiagnostics = {
  phaseCorrelation: 0.9,
  truePeakDbfs: -3,
  crestFactor: 12,
  recommendations: [],
}

function mountCard(props = {}) {
  return mount(DiagnosticTrackCard, { props: { track, ...props } })
}

function recommendations(card) {
  return new DOMWrapper(card.get('h5').element.parentElement.parentElement)
}

describe('DiagnosticTrackCard', () => {
  it('opens from the track header and shows an unaudited state until data is available', async () => {
    const card = mountCard()
    expect(card.get('h4').text()).toBe('lead.wav')
    expect(card.text()).toContain('Audio')
    expect(card.text()).toContain('Mono')
    expect(card.text()).toContain('Belum Dipindai')
    expect(card.find('h5').exists()).toBe(false)

    await card.get('h4').trigger('click')
    expect(card.text()).toContain('Data diagnostik DSP untuk trek ini belum tersedia.')
    expect(card.findComponent(LedPeakMeter).exists()).toBe(false)
    await card.get('button').trigger('click')
    expect(card.get('button').text()).toBe('Rincian')
    expect(card.find('h5').exists()).toBe(false)
  })

  it('uses saved diagnostics and the detected label, then gives explicit diagnostics and an edited label precedence', async () => {
    const saved = { ...cleanDiagnostics, healthStatus: 'Warning', phaseCorrelation: 0.25 }
    const card = mountCard({
      track: { ...track, isStereo: true, detectedLabel: 'Vocals: Lead', diagnosticResult: saved },
      pairedTrack: { fileName: 'lead-room.wav' },
    })
    expect(card.text()).toContain('Vocals: Lead')
    expect(card.text()).toContain('Perhatian')
    expect(card.text()).toMatch(/Pasangan:\s*lead-room\.wav/)
    expect(card.text()).toContain('Stereo')
    await card.get('button').trigger('click')
    expect(card.text()).toContain('Stereo Lebar')
    expect(card.text()).toContain('+0.25')

    await card.setProps({
      track: { ...track, instrumentLabel: 'Backing vocals', diagnosticResult: saved },
      diagnostic: { ...cleanDiagnostics, healthStatus: 'Critical', phaseCorrelation: -0.5 },
      pairInfo: { pairType: 'MIC_PAIR' },
    })
    expect(card.text()).toContain('Backing vocals')
    expect(card.text()).toContain('Kritis')
    expect(card.text()).toContain('Fasa Batal (Out of Phase)')
    expect(card.text()).toContain('-0.50')
    expect(card.text()).toContain('(MIC_PAIR)')
  })

  it.each([
    [{ status: 'REPAIRED' }],
    [{ repairedStorageKey: 'fixed-lead.flac' }],
  ])('prioritizes the repaired badge for %j even when the original track was critical', (repair) => {
    const card = mountCard({
      track: { ...track, ...repair, diagnosticResult: { ...cleanDiagnostics, healthStatus: 'Critical' } },
    })
    expect(card.text()).toContain('Telah Diperbaiki')
    expect(card.text()).not.toContain('Kritis')
  })

  it.each([
    [0, 'Stereo Lebar', '+0.00'],
    [0.399, 'Stereo Lebar', '+0.40'],
    [0.4, 'Fasa Terpadu (In Phase)', '+0.40'],
    [null, 'Fasa Terpadu (In Phase)', '+1.00'],
  ])('formats the phase reading %j and handles unavailable telemetry', async (phaseCorrelation, tone, number) => {
    const card = mountCard({ diagnostic: {
      phaseCorrelation, truePeakDbfs: null, crestFactor: null,
    } })
    await card.get('button').trigger('click')
    expect(card.text()).toContain(tone)
    expect(card.text()).toContain(number)
    const meter = card.getComponent(LedPeakMeter)
    expect(meter.props('value')).toBeNull()
    expect(card.text()).not.toContain('NaN')
    expect(recommendations(card).text()).toContain('Kondisi stem optimal')
  })

  it.each([
    ['hasPolarityInvert', 'Polaritas Terbalik'],
    ['hasFakeStereo', 'Fake Stereo (Haas Effect)'],
    ['hasCombFiltering', 'Comb Filtering Mikro'],
    ['hasClipping', 'Inter-Sample Peak Clipping'],
    ['hasSubRumble', 'Sub-Rumble (< 35 Hz)'],
    ['hasDcOffset', 'Penyimpangan DC Offset'],
  ])('shows the %s flag when it is the only reported anomaly', async (flag, label) => {
    const card = mountCard({ diagnostic: { ...cleanDiagnostics, [flag]: true } })
    await card.get('button').trigger('click')
    expect(card.text()).toContain(label)
    expect(card.getComponent(LedPeakMeter).props('isClipped')).toBe(flag === 'hasClipping')
  })

  it('shows only the returned recommendations and changes the callout for a critical item', async () => {
    const warning = { severity: 'WARNING', message: 'Periksa overlap mikrofon.' }
    const critical = { severity: 'CRITICAL', message: 'Balik polaritas kanal ini.' }
    const card = mountCard({ diagnostic: { ...cleanDiagnostics, recommendations: [warning] } })
    await card.get('button').trigger('click')
    expect(recommendations(card).classes()).toContain('bg-[#ffda40]/32')
    expect(recommendations(card).findAll('p').map((item) => item.text())).toEqual([warning.message])

    await card.setProps({ diagnostic: { ...cleanDiagnostics, recommendations: [warning, critical] } })
    expect(recommendations(card).classes()).toContain('bg-[#ff82c2]/22')
    expect(recommendations(card).findAll('p').map((item) => item.text())).toEqual([
      warning.message,
      critical.message,
    ])
  })
})
