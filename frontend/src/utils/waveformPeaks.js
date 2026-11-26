/**
 * Helper ekstraksi dan penggabungan peak waveform yang sejajar pada timeline sesi.
 */

function clampUnit(value) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value >= 1 ? 1 : value
}

/**
 * Mengekstrak array puncak amplitudo [0..1] dari AudioBuffer dan memetakannya
 * terhadap timeline targetDurationSec sehingga stem yang berdurasi berbeda
 * tetap sejajar secara horizontal.
 */
export function extractAlignedWaveformPeaks(audioBuffer, targetDurationSec = 0, binCount = 360) {
  const safeBins = Math.max(16, Math.floor(Number(binCount) || 360))
  if (!audioBuffer || audioBuffer.length === 0 || audioBuffer.sampleRate <= 0) {
    return new Array(safeBins).fill(0)
  }

  const totalSamples = audioBuffer.length
  const sampleRate = audioBuffer.sampleRate
  const channels = audioBuffer.numberOfChannels
  const channelData = []
  for (let c = 0; c < channels; c++) {
    channelData.push(audioBuffer.getChannelData(c))
  }

  const bufferDur = audioBuffer.duration > 0 ? audioBuffer.duration : totalSamples / sampleRate
  const effDur = Math.max(bufferDur, Number(targetDurationSec) || 0)
  const effectiveSamples = Math.max(totalSamples, Math.round(effDur * sampleRate))
  const samplesPerBin = effectiveSamples / safeBins

  const peaks = new Array(safeBins).fill(0)
  for (let i = 0; i < safeBins; i++) {
    const start = Math.floor(i * samplesPerBin)
    if (start >= totalSamples) break

    const end = Math.min(totalSamples, Math.max(start + 1, Math.floor((i + 1) * samplesPerBin)))
    const stride = Math.max(1, Math.floor((end - start) / 512))
    let maxVal = 0

    for (let s = start; s < end; s += stride) {
      for (let c = 0; c < channels; c++) {
        const v = Math.abs(channelData[c][s])
        if (v > maxVal) maxVal = v
      }
    }

    peaks[i] = clampUnit(maxVal)
  }

  return peaks
}

/**
 * Menggabungkan peak per-stem yang aktif (memperhitungkan Mode A/B, Mute, Solo,
 * dan fader volume masing-masing stem) menjadi kurva mixdown untuk Master Scrubber.
 */
export function mixWaveformPeaks(tracks, playbackMode = 'A', binCount = 360) {
  const safeBins = Math.max(16, Math.floor(Number(binCount) || 360))
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return new Array(safeBins).fill(0)
  }

  const hasAnySolo = tracks.some((t) => Boolean(t?.isSolo))
  const activeTracks = tracks.filter((t) => {
    if (!t) return false
    if (hasAnySolo) return Boolean(t.isSolo) && !t.isMuted
    return !t.isMuted
  })

  if (activeTracks.length === 0) {
    return new Array(safeBins).fill(0)
  }

  const mixed = new Array(safeBins).fill(0)
  for (let i = 0; i < safeBins; i++) {
    let sumSq = 0
    for (const track of activeTracks) {
      const sourcePeaks =
        playbackMode === 'B'
          ? track.repairedPeaks || track.rawPeaks
          : track.rawPeaks || track.repairedPeaks
      if (!Array.isArray(sourcePeaks) || sourcePeaks.length === 0) continue

      const mappedIndex =
        sourcePeaks.length === safeBins
          ? i
          : Math.min(sourcePeaks.length - 1, Math.floor((i / safeBins) * sourcePeaks.length))
      const vol = Number.isFinite(track.volume) ? Math.max(0, track.volume) : 1
      const samplePeak = clampUnit(sourcePeaks[mappedIndex]) * vol
      sumSq += samplePeak * samplePeak
    }
    mixed[i] = clampUnit(Math.sqrt(sumSq))
  }

  return mixed
}
