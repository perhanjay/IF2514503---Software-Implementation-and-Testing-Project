
import { ref, shallowRef, computed, watch, onUnmounted } from 'vue'
import {
  Upload,
  Play,
  Pause,
  Square,
  RotateCcw,
  Scissors,
  Download,
  FileAudio,
  Loader2,
  MousePointer,
  Plus,
  Merge,
  Trash2,
  Archive,
  Tag,
  CheckCircle2
} from 'lucide-vue-next'
import WaveformSplitterCanvas from '../audio/WaveformSplitterCanvas.vue'
import RetroSelect from '../ui/RetroSelect.vue'
import { useWorkbenchStore, WORKBENCH_EXPORT_FORMATS, WORKBENCH_TOKEN_COSTS } from '../../stores/workbench'

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024
const ALLOWED_EXT_REGEX = /\.(wav|flac|mp3)$/i
const PEAK_BIN_COUNT = 700
const FADE_OPTIONS_MS = [5, 15, 30]
const MIN_REGION_DURATION_SEC = 0.05
const MAX_REGIONS = 100

const STEM_DISPLAY_NAMES = {
  vocals: 'Vocals',
  drums: 'Drums',
  bass: 'Bass',
  other: 'Other'
}

const workbenchStore = useWorkbenchStore()

const isDragging = ref(false)
const localError = ref('')
const isDecodingRaw = ref(false)
const decodeError = ref('')
const downloadingAssetKey = ref(null)

// Auto-detection parameters (parity with Python worker detect_active_regions)
const thresholdDb = ref(-45)
const minSilenceGapMs = ref(300)
const minAssetMs = ref(100)
const padMs = ref(50)
const fadeMs = ref(15)

// Canvas & region editing state
const toolMode = ref('select') // 'select' | 'split'
const regions = ref([])
const selectedRegionId = ref(null)
const hasManualOverrides = ref(false)
const batchPrefix = ref('')

// Waveform & playback state
const rawBuffer = shallowRef(null)
const rawPeaks = ref([])
const rawDurationSec = ref(0)
const isPlaying = ref(false)
const playingRegionId = ref(null)
const currentTimeSec = ref(0)

// Server-sliced result inline <audio> preview state
const playingResultKey = ref(null)

// Web Audio & DOM media resources
let audioCtx = null
let activeSource = null
let activeGain = null
let rafId = null
let playbackStartedAtCtx = 0
let clipEndSec = null
let sourceLoadToken = 0
let regionUidCounter = 0
let resultAudioEl = null

const hasSource = computed(() => workbenchStore.hasSplitterSource)
const hasJobSource = computed(() => Boolean(workbenchStore.splitterSource.jobId))
const hasSplitResult = computed(() => Boolean(workbenchStore.splitResult))

const availableJobStems = computed(() => {
  if (!workbenchStore.hasCompletedJob) return []
  return workbenchStore.job?.stems || []
})

const sortedRegions = computed(() => {
  return [...regions.value].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
})

const selectedRegion = computed(() => {
  if (!selectedRegionId.value) return null
  return sortedRegions.value.find((r) => r.id === selectedRegionId.value) || null
})

const splitPlayheadTarget = computed(() => {
  const t = Number(currentTimeSec.value) || 0
  const candidate =
    selectedRegion.value &&
    t >= selectedRegion.value.startSec + MIN_REGION_DURATION_SEC &&
    t <= selectedRegion.value.endSec - MIN_REGION_DURATION_SEC
      ? selectedRegion.value
      : sortedRegions.value.find(
          (r) =>
            t >= r.startSec + MIN_REGION_DURATION_SEC &&
            t <= r.endSec - MIN_REGION_DURATION_SEC
        )
  return candidate || null
})

const canSplitAtPlayhead = computed(() => Boolean(splitPlayheadTarget.value) && !isDecodingRaw.value)
const canAddManualRegion = computed(() => {
  if (!rawBuffer.value || rawDurationSec.value < MIN_REGION_DURATION_SEC || isDecodingRaw.value) return false
  if (sortedRegions.value.length >= MAX_REGIONS) return false
  return Boolean(findLargestAvailableGap())
})

const isOverRegionLimit = computed(() => sortedRegions.value.length > MAX_REGIONS)

const canExecuteSplit = computed(() => {
  return (
    hasSource.value &&
    !isDecodingRaw.value &&
    !workbenchStore.isSplitting &&
    sortedRegions.value.length >= 1 &&
    sortedRegions.value.length <= MAX_REGIONS
  )
})

function nextRegionId() {
  regionUidCounter += 1
  return `reg-${regionUidCounter}`
}

function roundTime(val) {
  return Math.round(Number(val) * 1000) / 1000
}

function sanitizePrefixSegment(raw) {
  if (typeof raw !== 'string') return ''
  const cleaned = raw
    .trim()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
  return cleaned
}

function getDefaultNamePrefix() {
  const custom = sanitizePrefixSegment(batchPrefix.value)
  if (custom) return custom

  const stemName = sanitizePrefixSegment(workbenchStore.splitterSource.stemName || '')
  if (stemName) return stemName

  const fileBase = sanitizePrefixSegment(workbenchStore.splitterSource.fileName || '')
  return fileBase || 'asset'
}

function formatRegionAssetName(prefix, index) {
  const safePrefix = sanitizePrefixSegment(prefix) || 'asset'
  return `${safePrefix}_${String(index + 1).padStart(2, '0')}`
}

function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const tenths = Math.floor((safe % 1) * 10)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`
}

function formatDurationSeconds(seconds) {
  const safe = Math.max(0, Number(seconds) || 0)
  return `${safe.toFixed(2)} dtk`
}

function extractPeaks(audioBuffer, binCount = PEAK_BIN_COUNT) {
  if (!audioBuffer || audioBuffer.length === 0) return []
  const channels = audioBuffer.numberOfChannels
  const totalSamples = audioBuffer.length
  const samplesPerBin = Math.max(1, Math.floor(totalSamples / binCount))
  const channelData = []
  for (let c = 0; c < channels; c++) {
    channelData.push(audioBuffer.getChannelData(c))
  }

  const peaks = new Array(binCount).fill(0)
  for (let i = 0; i < binCount; i++) {
    const start = i * samplesPerBin
    const end = i === binCount - 1 ? totalSamples : Math.min(totalSamples, start + samplesPerBin)
    let maxVal = 0
    const stride = Math.max(1, Math.floor((end - start) / 512))
    for (let s = start; s < end; s += stride) {
      for (let c = 0; c < channels; c++) {
        const v = Math.abs(channelData[c][s])
        if (v > maxVal) maxVal = v
      }
    }
    peaks[i] = Math.min(1, maxVal)
  }
  return peaks
}

/**
 * Mirrors worker/src/workbench/silence_trimmer.py `detect_active_regions`
 * using a 10 ms frame peak envelope, gap bridging, min-duration filtering,
 * and gap-midpoint clamped padding so regions never overlap.
 */
function detectRegionsFromBuffer(
  audioBuffer,
  {
    thresholdDb: thresh = -45,
    minSilenceGapMs: gapMs = 300,
    minAssetMs: minDurMs = 100,
    padMs: pad = 50,
    prefix = ''
  } = {}
) {
  if (!audioBuffer || audioBuffer.length === 0 || audioBuffer.sampleRate <= 0) {
    return []
  }

  const sampleRate = audioBuffer.sampleRate
  const totalSamples = audioBuffer.length
  const numChannels = audioBuffer.numberOfChannels
  const channelData = []
  for (let c = 0; c < numChannels; c++) {
    channelData.push(audioBuffer.getChannelData(c))
  }

  const winSize = Math.max(1, Math.round(0.01 * sampleRate))
  const thresholdAmp = Math.pow(10, Number(thresh) / 20)
  const nFull = Math.floor(totalSamples / winSize)
  const hasTail = totalSamples % winSize > 0
  const numFrames = nFull + (hasTail ? 1 : 0)

  const framePeaks = new Float32Array(numFrames)
  for (let f = 0; f < numFrames; f++) {
    const start = f * winSize
    const end = Math.min(totalSamples, start + winSize)
    let maxVal = 0
    for (let c = 0; c < numChannels; c++) {
      const ch = channelData[c]
      for (let s = start; s < end; s++) {
        const absVal = Math.abs(ch[s])
        if (absVal > maxVal) maxVal = absVal
      }
    }
    framePeaks[f] = maxVal
  }

  // Extract contiguous runs of active 10ms frames
  const rawRuns = []
  let runStart = -1
  for (let f = 0; f < numFrames; f++) {
    const isActive = framePeaks[f] >= thresholdAmp
    if (isActive && runStart === -1) {
      runStart = f
    } else if (!isActive && runStart !== -1) {
      rawRuns.push([runStart, f])
      runStart = -1
    }
  }
  if (runStart !== -1) {
    rawRuns.push([runStart, numFrames])
  }

  if (rawRuns.length === 0) {
    return []
  }

  // Bridge silence gaps shorter than minSilenceGapMs
  const minGapSamples = Math.max(0, Math.round((Math.max(0, Number(gapMs)) / 1000) * sampleRate))
  const bridgedRuns = [[rawRuns[0][0], rawRuns[0][1]]]
  for (let i = 1; i < rawRuns.length; i++) {
    const [startF, endF] = rawRuns[i]
    const prevRun = bridgedRuns[bridgedRuns.length - 1]
    const gapSamples = (startF - prevRun[1]) * winSize
    if (gapSamples < minGapSamples) {
      prevRun[1] = endF
    } else {
      bridgedRuns.push([startF, endF])
    }
  }

  // Filter short bursts < minAssetMs
  const minAssetSamples = Math.max(1, Math.round((Math.max(0, Number(minDurMs)) / 1000) * sampleRate))
  const filteredRuns = []
  for (const [startF, endF] of bridgedRuns) {
    const startSample = startF * winSize
    const endSample = Math.min(totalSamples, endF * winSize)
    if (endSample - startSample >= minAssetSamples) {
      filteredRuns.push([startSample, endSample])
    }
  }

  if (filteredRuns.length === 0) {
    return []
  }

  // Apply symmetric padding clamped at gap midpoints so adjacent regions never overlap
  const padSamples = Math.max(0, Math.round((Math.max(0, Number(pad)) / 1000) * sampleRate))
  const paddedBounds = filteredRuns.map(([rawS, rawE]) => [
    Math.max(0, rawS - padSamples),
    Math.min(totalSamples, rawE + padSamples),
    rawS,
    rawE
  ])

  for (let i = 0; i < paddedBounds.length - 1; i++) {
    if (paddedBounds[i][1] > paddedBounds[i + 1][0]) {
      const gapMid = Math.floor((paddedBounds[i][3] + paddedBounds[i + 1][2]) / 2)
      paddedBounds[i][1] = gapMid
      paddedBounds[i + 1][0] = gapMid
    }
  }

  const namePrefix = sanitizePrefixSegment(prefix) || 'asset'
  const durSec = audioBuffer.duration || totalSamples / sampleRate
  const detected = []

  for (let i = 0; i < paddedBounds.length; i++) {
    const [s, e] = paddedBounds[i]
    const startSec = Math.max(0, Math.min(durSec, roundTime(s / sampleRate)))
    const endSec = Math.max(startSec, Math.min(durSec, roundTime(e / sampleRate)))
    if (endSec - startSec < MIN_REGION_DURATION_SEC) continue
    if (detected.length > 0 && startSec < detected[detected.length - 1].endSec) {
      continue
    }
    detected.push({
      id: nextRegionId(),
      name: formatRegionAssetName(namePrefix, detected.length),
      startSec,
      endSec
    })
  }

  return detected
}

function runAutoDetection() {
  if (!rawBuffer.value) {
    regions.value = []
    selectedRegionId.value = null
    return
  }

  const detected = detectRegionsFromBuffer(rawBuffer.value, {
    thresholdDb: thresholdDb.value,
    minSilenceGapMs: minSilenceGapMs.value,
    minAssetMs: minAssetMs.value,
    padMs: padMs.value,
    prefix: getDefaultNamePrefix()
  })

  regions.value = detected
  hasManualOverrides.value = false

  if (detected.length > 0) {
    if (!detected.some((r) => r.id === selectedRegionId.value)) {
      selectedRegionId.value = detected[0].id
    }
  } else {
    selectedRegionId.value = null
  }
}

function handleResetAutoDetect() {
  if (playingRegionId.value) {
    stopMainPlayback(false)
  }
  runAutoDetection()
}

// =========================================================================
// Web Audio & Result Preview Lifecycle Management
// =========================================================================

function ensureAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    audioCtx = new AudioContextClass()
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {})
  }
  return audioCtx
}

function stopRafLoop() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

function stopResultAudioPreview() {
  if (resultAudioEl) {
    try {
      resultAudioEl.pause()
      resultAudioEl.removeAttribute('src')
      resultAudioEl.load()
    } catch {
      // ignore
    }
    resultAudioEl.onended = null
    resultAudioEl.onerror = null
    resultAudioEl = null
  }
  playingResultKey.value = null
}

function stopActiveSource(fadeOutSec = 0) {
  stopRafLoop()
  if (activeSource) {
    const srcToStop = activeSource
    const gainToStop = activeGain
    activeSource = null
    activeGain = null

    if (fadeOutSec > 0 && audioCtx && gainToStop) {
      try {
        const now = audioCtx.currentTime
        gainToStop.gain.cancelScheduledValues(now)
        gainToStop.gain.setValueAtTime(gainToStop.gain.value, now)
        gainToStop.gain.linearRampToValueAtTime(0, now + fadeOutSec)
        srcToStop.stop(now + fadeOutSec + 0.002)
      } catch {
        try {
          srcToStop.stop()
        } catch {
          // ignore
        }
      }
      setTimeout(() => {
        try {
          srcToStop.disconnect()
        } catch {
          // ignore
        }
        try {
          gainToStop.disconnect()
        } catch {
          // ignore
        }
      }, Math.ceil((fadeOutSec + 0.02) * 1000))
    } else {
      try {
        srcToStop.onended = null
        srcToStop.stop()
      } catch {
        // ignore
      }
      try {
        srcToStop.disconnect()
      } catch {
        // ignore
      }
      if (gainToStop) {
        try {
          gainToStop.disconnect()
        } catch {
          // ignore
        }
      }
    }
  }
}

function stopMainPlayback(resetPosition = false) {
  stopActiveSource(0)
  isPlaying.value = false
  playingRegionId.value = null
  clipEndSec = null
  if (resetPosition) {
    currentTimeSec.value = 0
  }
}

function stopPlayback(resetPosition = false) {
  stopMainPlayback(resetPosition)
  stopResultAudioPreview()
}

function disposeAudio() {
  sourceLoadToken += 1
  stopPlayback(true)
  rawBuffer.value = null
  if (audioCtx) {
    try {
      if (audioCtx.state !== 'closed') {
        audioCtx.close()?.catch?.(() => {})
      }
    } catch {
      // ignore
    }
    audioCtx = null
  }
}

function startRafLoop(endBoundSec, resetOnFinish = true) {
  stopRafLoop()
  const tick = () => {
    if (!isPlaying.value || !audioCtx) return
    const elapsed = Math.max(0, audioCtx.currentTime - playbackStartedAtCtx)
    if (endBoundSec > 0 && elapsed >= endBoundSec) {
      if (resetOnFinish) {
        stopMainPlayback(true)
      } else {
        stopMainPlayback(false)
        currentTimeSec.value = endBoundSec
      }
      return
    }
    currentTimeSec.value = Math.min(elapsed, endBoundSec || elapsed)
    rafId = requestAnimationFrame(tick)
  }
  rafId = requestAnimationFrame(tick)
}

function startBufferAt(buffer, offsetSec, { endSec = null, regionId = null, fadeInSec = 0.005 } = {}) {
  if (!buffer) return
  stopResultAudioPreview()

  const ctx = ensureAudioContext()
  stopActiveSource(fadeInSec)

  const bufDur = buffer.duration || 0
  const targetEnd = endSec !== null ? Math.min(bufDur, Math.max(0, endSec)) : bufDur
  const safeOffset = Math.max(0, Math.min(offsetSec, Math.max(0, targetEnd - 0.01)))
  const playDuration = Math.max(0.01, targetEnd - safeOffset)
  const now = ctx.currentTime

  const source = ctx.createBufferSource()
  source.buffer = buffer

  const gain = ctx.createGain()
  gain.gain.setValueAtTime(0, now)
  gain.gain.linearRampToValueAtTime(1.0, now + fadeInSec)

  source.connect(gain)
  gain.connect(ctx.destination)

  if (endSec !== null) {
    source.start(now, safeOffset, playDuration)
  } else {
    source.start(now, safeOffset)
  }

  activeSource = source
  activeGain = gain
  playbackStartedAtCtx = now - safeOffset
  clipEndSec = endSec !== null ? targetEnd : null
  playingRegionId.value = regionId
  currentTimeSec.value = safeOffset
  isPlaying.value = true

  startRafLoop(targetEnd, endSec === null)
}

function togglePlayPause() {
  if (!rawBuffer.value || isDecodingRaw.value) return
  if (isPlaying.value && !playingRegionId.value) {
    stopMainPlayback(false)
  } else {
    const dur = rawBuffer.value.duration || 0
    const startAt = currentTimeSec.value >= dur ? 0 : currentTimeSec.value
    startBufferAt(rawBuffer.value, startAt, { regionId: null, fadeInSec: 0.005 })
  }
}

function handleStopClick() {
  stopMainPlayback(true)
}

function handleSeek(targetSec) {
  const dur = rawDurationSec.value || 0
  const clamped = Math.max(0, Math.min(Number(targetSec) || 0, dur))
  currentTimeSec.value = clamped
  if (isPlaying.value && rawBuffer.value) {
    startBufferAt(rawBuffer.value, clamped, { regionId: null, fadeInSec: 0.005 })
  }
}

function toggleRegionClipPlay(region) {
  if (!rawBuffer.value || !region || isDecodingRaw.value) return
  if (isPlaying.value && playingRegionId.value === region.id) {
    stopMainPlayback(false)
    return
  }
  selectedRegionId.value = region.id
  startBufferAt(rawBuffer.value, region.startSec, {
    endSec: region.endSec,
    regionId: region.id,
    fadeInSec: 0.005
  })
}

function toggleResultAssetPreview(asset) {
  const previewUrl = asset?.previewAudioUrl || asset?.audioUrl
  if (!previewUrl || !asset?.storageKey) return
  if (playingResultKey.value === asset.storageKey) {
    stopResultAudioPreview()
    return
  }

  stopMainPlayback(false)
  stopResultAudioPreview()

  const audio = new Audio(previewUrl)
  audio.preload = 'auto'
  playingResultKey.value = asset.storageKey
  resultAudioEl = audio

  audio.onended = () => {
    if (resultAudioEl === audio) {
      playingResultKey.value = null
      resultAudioEl = null
    }
  }
  audio.onerror = () => {
    if (resultAudioEl === audio) {
      playingResultKey.value = null
      resultAudioEl = null
      localError.value = `Gagal memutar pratinjau aset ${asset.fileName || asset.name}.`
    }
  }

  audio.play().catch((err) => {
    if (resultAudioEl === audio) {
      playingResultKey.value = null
      resultAudioEl = null
      localError.value = err?.message || 'Gagal memulai pemutaran pratinjau aset.'
    }
  })
}

// =========================================================================
// Audio Source Decoding
// =========================================================================

async function loadRawSourceBuffer() {
  const token = ++sourceLoadToken
  stopPlayback(true)
  rawBuffer.value = null
  rawPeaks.value = []
  regions.value = []
  selectedRegionId.value = null
  batchPrefix.value = ''
  hasManualOverrides.value = false
  rawDurationSec.value = Number(workbenchStore.splitterSource.rawDurationSec || 0)
  decodeError.value = ''
  localError.value = ''

  const file = workbenchStore.splitterSource.file
  const rawUrl = workbenchStore.splitterSource.rawUrl
  if (!file && !rawUrl) {
    return
  }

  isDecodingRaw.value = true
  try {
    const ctx = ensureAudioContext()
    let arrayBuffer
    if (file) {
      arrayBuffer = await file.arrayBuffer()
    } else {
      const res = await fetch(rawUrl, { cache: 'no-store' })
      if (!res.ok) {
        throw new Error(`Gagal mengambil audio sumber (HTTP ${res.status})`)
      }
      arrayBuffer = await res.arrayBuffer()
    }

    const decoded = await ctx.decodeAudioData(arrayBuffer)
    if (token !== sourceLoadToken) return

    rawBuffer.value = decoded
    rawDurationSec.value = decoded.duration
    rawPeaks.value = extractPeaks(decoded, PEAK_BIN_COUNT)
    workbenchStore.setSplitterDuration(decoded.duration)
    runAutoDetection()
  } catch (err) {
    if (token !== sourceLoadToken) return
    decodeError.value = err.message || 'Gagal mendekode berkas audio untuk deteksi region.'
  } finally {
    if (token === sourceLoadToken) {
      isDecodingRaw.value = false
    }
  }
}

watch(
  () => [
    workbenchStore.splitterSource.file,
    workbenchStore.splitterSource.rawUrl,
    workbenchStore.splitterSource.jobId,
    workbenchStore.splitterSource.stemName
  ],
  () => {
    loadRawSourceBuffer()
  },
  { immediate: true }
)

watch(
  () => [thresholdDb.value, minSilenceGapMs.value, minAssetMs.value, padMs.value],
  () => {
    if (rawBuffer.value && !isDecodingRaw.value) {
      if (playingRegionId.value) {
        stopMainPlayback(false)
      }
      runAutoDetection()
    }
  }
)

watch(
  () => workbenchStore.activeTab,
  (tab) => {
    if (tab !== 'splitter') {
      stopPlayback(false)
    }
  }
)

// =========================================================================
// Region Editing & Manual Overrides
// =========================================================================

function handleSelectRegion(regionId) {
  selectedRegionId.value = regionId
}

function handleUpdateRegionBounds({ id, startSec, endSec }) {
  const list = sortedRegions.value
  const idx = list.findIndex((r) => r.id === id)
  if (idx < 0) return

  const dur = rawDurationSec.value || 0
  const prevEnd = idx > 0 ? list[idx - 1].endSec : 0
  const nextStart = idx < list.length - 1 ? list[idx + 1].startSec : dur

  const clampedStart = roundTime(Math.max(prevEnd, Math.min(Number(startSec) || 0, nextStart - MIN_REGION_DURATION_SEC)))
  const clampedEnd = roundTime(Math.min(nextStart, Math.max(Number(endSec) || 0, clampedStart + MIN_REGION_DURATION_SEC)))

  if (clampedEnd - clampedStart < MIN_REGION_DURATION_SEC) return

  regions.value = regions.value.map((r) =>
    r.id === id ? { ...r, startSec: clampedStart, endSec: clampedEnd } : r
  )
  hasManualOverrides.value = true
}

function buildSplitRightName(leftName) {
  const clean = (leftName || 'asset').trim()
  const baseMatch = clean.match(/^(.*?)_part(\d+)$/i)
  if (baseMatch) {
    return `${baseMatch[1]}_part${Number(baseMatch[2]) + 1}`
  }
  return `${clean}_part2`
}

function handleSplitRegionAt({ id, timeSec }) {
  if (sortedRegions.value.length >= MAX_REGIONS) {
    localError.value = `Maksimal ${MAX_REGIONS} segmen per pemrosesan.`
    return
  }

  const target = regions.value.find((r) => r.id === id)
  if (!target) return

  const splitAt = roundTime(timeSec)
  if (
    splitAt < target.startSec + MIN_REGION_DURATION_SEC ||
    splitAt > target.endSec - MIN_REGION_DURATION_SEC
  ) {
    return
  }

  if (playingRegionId.value === id) {
    stopMainPlayback(false)
  }

  const rightId = nextRegionId()
  const leftRegion = {
    ...target,
    endSec: splitAt
  }
  const rightRegion = {
    id: rightId,
    name: buildSplitRightName(target.name),
    startSec: splitAt,
    endSec: target.endSec
  }

  regions.value = regions.value
    .flatMap((r) => (r.id === id ? [leftRegion, rightRegion] : [r]))
    .sort((a, b) => a.startSec - b.startSec)

  selectedRegionId.value = rightId
  hasManualOverrides.value = true
  localError.value = ''
}

function handleSplitAtPlayhead() {
  const target = splitPlayheadTarget.value
  if (!target) return
  handleSplitRegionAt({ id: target.id, timeSec: currentTimeSec.value })
}

function findLargestAvailableGap() {
  const dur = Number(rawDurationSec.value) || 0
  if (dur < MIN_REGION_DURATION_SEC) return null

  const list = sortedRegions.value
  if (list.length === 0) {
    return { startSec: 0, endSec: roundTime(dur) }
  }

  let bestGap = null
  let bestLen = 0
  let cursor = 0

  for (const r of list) {
    const gapLen = r.startSec - cursor
    if (gapLen >= MIN_REGION_DURATION_SEC && gapLen > bestLen) {
      bestLen = gapLen
      bestGap = { startSec: roundTime(cursor), endSec: roundTime(r.startSec) }
    }
    cursor = Math.max(cursor, r.endSec)
  }

  const tailLen = dur - cursor
  if (tailLen >= MIN_REGION_DURATION_SEC && tailLen > bestLen) {
    bestGap = { startSec: roundTime(cursor), endSec: roundTime(dur) }
  }

  return bestGap
}

function handleAddManualRegion() {
  if (!canAddManualRegion.value) return
  const gap = findLargestAvailableGap()
  if (!gap || gap.endSec - gap.startSec < MIN_REGION_DURATION_SEC) return

  const newId = nextRegionId()
  const nextIndex = sortedRegions.value.length
  const newRegion = {
    id: newId,
    name: formatRegionAssetName(getDefaultNamePrefix(), nextIndex),
    startSec: gap.startSec,
    endSec: gap.endSec
  }

  regions.value = [...regions.value, newRegion].sort((a, b) => a.startSec - b.startSec)
  selectedRegionId.value = newId
  hasManualOverrides.value = true
  localError.value = ''
}

function handleMergeWithNext(index) {
  const list = sortedRegions.value
  if (index < 0 || index >= list.length - 1) return

  const first = list[index]
  const second = list[index + 1]

  if (playingRegionId.value === first.id || playingRegionId.value === second.id) {
    stopMainPlayback(false)
  }

  const merged = {
    ...first,
    endSec: second.endSec
  }

  regions.value = list
    .filter((r) => r.id !== second.id)
    .map((r) => (r.id === first.id ? merged : r))

  selectedRegionId.value = merged.id
  hasManualOverrides.value = true
}

function handleDeleteRegion(regionId) {
  if (playingRegionId.value === regionId) {
    stopMainPlayback(false)
  }
  const list = sortedRegions.value
  const removedIdx = list.findIndex((r) => r.id === regionId)
  if (removedIdx < 0) return

  const nextList = list.filter((r) => r.id !== regionId)
  regions.value = nextList

  if (selectedRegionId.value === regionId) {
    const fallback = nextList[Math.min(removedIdx, nextList.length - 1)] || null
    selectedRegionId.value = fallback ? fallback.id : null
  }
  hasManualOverrides.value = true
}

function handleApplyBatchPrefix() {
  const prefix = sanitizePrefixSegment(batchPrefix.value) || getDefaultNamePrefix()
  const list = sortedRegions.value
  const nextNamesById = new Map()
  list.forEach((r, idx) => {
    nextNamesById.set(r.id, formatRegionAssetName(prefix, idx))
  })
  regions.value = regions.value.map((r) => ({
    ...r,
    name: nextNamesById.get(r.id) || r.name
  }))
  hasManualOverrides.value = true
}

// =========================================================================
// File Selection, Server Split & Export Downloads
// =========================================================================

function validateLocalFile(file) {
  if (!file) return 'Pilih berkas audio terlebih dahulu.'
  if (!ALLOWED_EXT_REGEX.test(file.name || '')) {
    return 'Format berkas tidak didukung. Gunakan .wav, .flac, atau .mp3.'
  }
  if (file.size <= 0) {
    return 'Berkas audio kosong (0 byte).'
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'Ukuran berkas melebihi batas maksimal 100 MB.'
  }
  return ''
}

function handleLocalFileAssign(file) {
  localError.value = ''
  const err = validateLocalFile(file)
  if (err) {
    localError.value = err
    return
  }
  stopPlayback(true)
  workbenchStore.loadLocalFileInSplitter(file)
}

function handleFileInputChange(e) {
  const file = e.target.files?.[0]
  if (file) {
    handleLocalFileAssign(file)
  }
  if (e.target) {
    e.target.value = ''
  }
}

function handleDrop(e) {
  isDragging.value = false
  const file = e.dataTransfer?.files?.[0]
  if (file) {
    handleLocalFileAssign(file)
  }
}

async function handleExecuteSplit() {
  if (!canExecuteSplit.value) return
  localError.value = ''
  decodeError.value = ''
  stopPlayback(false)

  try {
    await workbenchStore.executeSplit({
      regions: sortedRegions.value.map((r, idx) => ({
        name: (r.name || '').trim() || formatRegionAssetName(getDefaultNamePrefix(), idx),
        startSec: r.startSec,
        endSec: r.endSec
      })),
      fadeMs: fadeMs.value
    })
  } catch {
    // Store error banner displays backend error message
  }
}

async function handleDownloadSingleAsset(asset) {
  if (!asset?.storageKey) return
  downloadingAssetKey.value = asset.storageKey
  try {
    await workbenchStore.downloadSplitAsset(asset, workbenchStore.downloadFormat)
  } catch {
    // Store error banner displays error
  } finally {
    downloadingAssetKey.value = null
  }
}

async function handleDownloadAllZip() {
  stopResultAudioPreview()
  try {
    await workbenchStore.downloadSplitZip(workbenchStore.downloadFormat)
  } catch {
    // Store error banner displays error
  }
}

onUnmounted(() => {
  disposeAudio()
})

defineExpose({
  stopPlayback: () => stopPlayback(false)
})
