import { describe, expect, it } from 'vitest'
import { extractAlignedWaveformPeaks, mixWaveformPeaks } from '../src/utils/waveformPeaks.js'

describe('extractAlignedWaveformPeaks', () => {
  it('returns zero bins for absent, empty, or invalid-rate buffers and clamps bin count', () => {
    expect(extractAlignedWaveformPeaks(null, 0, 2)).toHaveLength(16)
    expect(extractAlignedWaveformPeaks({ length: 0, sampleRate: 48000 }, 0, 0)).toHaveLength(360)
    expect(extractAlignedWaveformPeaks({ length: 4, sampleRate: 0 }, 0, 8)).toEqual(Array(16).fill(0))
  })

  it('uses the maximum across channels, clamps peaks, and leaves bins outside the audio duration empty', () => {
    const channels = [
      new Float32Array([0.1, -0.5, 1.4, 0.2]),
      new Float32Array([-0.8, 0.1, 0.2, Number.NaN]),
    ]
    const audioBuffer = {
      length: 4,
      sampleRate: 4,
      numberOfChannels: channels.length,
      duration: 1,
      getChannelData: (index) => channels[index],
    }

    const peaks = extractAlignedWaveformPeaks(audioBuffer, 2, 16)
    expect(peaks).toHaveLength(16)
    const expectedSamples = [0.8, 0.8, 0.5, 0.5, 1, 1, 0.2, 0.2]
    expectedSamples.forEach((sample, index) => expect(peaks[index]).toBeCloseTo(sample, 6))
    expect(peaks.slice(8)).toEqual(Array(8).fill(0))
  })

  it('falls back to sample-derived duration and treats non-finite amplitude as zero', () => {
    const audioBuffer = {
      length: 2,
      sampleRate: 2,
      numberOfChannels: 1,
      duration: 0,
      getChannelData: () => new Float32Array([Number.NaN, 0.25]),
    }
    const peaks = extractAlignedWaveformPeaks(audioBuffer, Number.NaN, 16)
    expect(peaks[0]).toBe(0)
    expect(peaks[8]).toBe(0.25)
  })
})

describe('mixWaveformPeaks', () => {
  it('returns silence for empty tracks and for a soloed set that is muted', () => {
    expect(mixWaveformPeaks(null, 'A', 2)).toEqual(Array(16).fill(0))
    expect(mixWaveformPeaks([], 'A', 0)).toHaveLength(360)
    expect(mixWaveformPeaks([{ isSolo: true, isMuted: true, rawPeaks: [1] }], 'A', 16)).toEqual(Array(16).fill(0))
  })

  it('mixes active tracks by mode, rescales bins, applies volume, and clamps the result', () => {
    const tracks = [
      { rawPeaks: [0.3, 0.6, ...Array(14).fill(0)], repairedPeaks: [0.4, 0.8, ...Array(14).fill(0)], volume: 2 },
      { rawPeaks: [0.4, 0.2, ...Array(14).fill(0)], repairedPeaks: [], volume: -1 },
      { rawPeaks: Array(16).fill(1), isMuted: true, volume: 1 },
      null,
    ]

    expect(mixWaveformPeaks(tracks, 'A', 16).slice(0, 2)).toEqual([0.6, 1])
    expect(mixWaveformPeaks(tracks, 'B', 16).slice(0, 2)).toEqual([0.8, 1])
  })

  it('uses only unmuted solo tracks and skips missing or empty peak arrays', () => {
    const tracks = [
      { isSolo: false, rawPeaks: Array(16).fill(1) },
      { isSolo: true, isMuted: false, repairedPeaks: [0.5, 0, ...Array(14).fill(0)] },
      { isSolo: true, isMuted: true, rawPeaks: Array(16).fill(1) },
      { isSolo: true, isMuted: false, rawPeaks: [] },
    ]
    expect(mixWaveformPeaks(tracks, 'B', 16).slice(0, 2)).toEqual([0.5, 0])
  })

  it('uses repaired peaks as the mode-A fallback and maps equal-sized arrays directly', () => {
    const peaks = Array(16).fill(0)
    peaks[0] = 0.75
    const mixed = mixWaveformPeaks([
      { repairedPeaks: peaks, volume: Number.NaN },
      { volume: 1 },
    ], 'A', 16)

    expect(mixed[0]).toBe(0.75)
    expect(mixed.slice(1)).toEqual(Array(15).fill(0))
  })
})
