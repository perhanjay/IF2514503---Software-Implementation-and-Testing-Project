
import { ref, computed, watch, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import {
  Upload,
  Play,
  Pause,
  Square,
  Download,
  Scissors,
  ArrowRight,
  Archive,
  Music2,
  Loader2,
  CheckCircle2,
  FileAudio,
  X
} from 'lucide-vue-next'
import RetroSelect from '../ui/RetroSelect.vue'
import { useWorkbenchStore, WORKBENCH_EXPORT_FORMATS, WORKBENCH_TOKEN_COSTS } from '../../stores/workbench'

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024
const ALLOWED_EXT_REGEX = /\.(wav|flac|mp3)$/i

const STEM_DISPLAY_NAMES = {
  vocals: 'Vocals',
  drums: 'Drums',
  bass: 'Bass',
  other: 'Other'
}

const router = useRouter()
const workbenchStore = useWorkbenchStore()

const fileInputRef = ref(null)
const selectedFile = ref(null)
const isDragging = ref(false)
const localError = ref('')
const downloadingStemName = ref(null)

// Synchronized Web Audio Multi-Stem Player state
const isLoadingBuffers = ref(false)
const bufferError = ref('')
const isPlaying = ref(false)
const currentTimeSec = ref(0)
const durationSec = ref(0)
const stemStates = ref({}) // { [stemName]: { muted: boolean, solo: boolean } }

let audioCtx = null
let masterGain = null
let stemBuffers = new Map() // stemName -> AudioBuffer
let activeNodes = new Map() // stemName -> { source: AudioBufferSourceNode, gain: GainNode }
let rafId = null
let playbackStartedAtCtx = 0
let pausedOffsetSec = 0
let loadToken = 0

const hasCompleted = computed(() => workbenchStore.hasCompletedJob)
const isBusy = computed(() => workbenchStore.isUploading || workbenchStore.isJobRunning)
const stems = computed(() => workbenchStore.job?.stems || [])

const progressPercent = computed(() => {
  const val = Number(workbenchStore.job?.progress ?? 0)
  return Math.max(0, Math.min(100, Math.round(val)))
})

const hasAnySolo = computed(() => {
  return Object.values(stemStates.value).some((s) => s?.solo)
})

function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const tenths = Math.floor((safe % 1) * 10)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`
}

function formatFileSizeMb(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(2)
}

function validateFile(file) {
  if (!file) return 'Pilih berkas audio terlebih dahulu.'
  if (!ALLOWED_EXT_REGEX.test(file.name || '')) {
    return 'Format berkas tidak didukung. Gunakan format .wav, .flac, atau .mp3.'
  }
  if (file.size <= 0) {
    return 'Berkas audio kosong (0 byte).'
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'Ukuran berkas melebihi batas maksimal 100 MB.'
  }
  return ''
}

function assignSelectedFile(file) {
  localError.value = ''
  workbenchStore.clearError()
  const err = validateFile(file)
  if (err) {
    localError.value = err
    selectedFile.value = null
    return
  }
  selectedFile.value = file
}

function handleFileSelect(e) {
  const file = e.target.files?.[0]
  if (file) {
    assignSelectedFile(file)
  }
  if (e.target) {
    e.target.value = ''
  }
}

function handleDrop(e) {
  isDragging.value = false
  const file = e.dataTransfer?.files?.[0]
  if (file) {
    assignSelectedFile(file)
  }
}

function clearSelectedFile() {
  selectedFile.value = null
  localError.value = ''
}

async function handleStartSeparation() {
  if (!selectedFile.value) {
    localError.value = 'Pilih berkas audio (.wav, .flac, atau .mp3) sebelum memulai.'
    return
  }
  const err = validateFile(selectedFile.value)
  if (err) {
    localError.value = err
    return
  }

  localError.value = ''
  stopPlayback()
  try {
    await workbenchStore.startSeparation(selectedFile.value)
  } catch {
    // Store captures and displays error
  }
}

// =========================================================================
// Web Audio API Synchronized Multi-Stem Preview Engine
// =========================================================================

function ensureAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    audioCtx = new AudioContextClass()
    masterGain = audioCtx.createGain()
    masterGain.gain.value = 1.0
    masterGain.connect(audioCtx.destination)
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

function disconnectActiveNodes() {
  for (const { source, gain } of activeNodes.values()) {
    try {
      source.onended = null
      source.stop()
    } catch {
      // already stopped
    }
    try {
      source.disconnect()
    } catch {
      // ignore
    }
    try {
      gain.disconnect()
    } catch {
      // ignore
    }
  }
  activeNodes.clear()
}

function stopPlayback(resetPosition = true) {
  disconnectActiveNodes()
  stopRafLoop()
  isPlaying.value = false
  if (resetPosition) {
    pausedOffsetSec = 0
    currentTimeSec.value = 0
  }
}

function disposeAudio() {
  loadToken += 1
  stopPlayback(true)
  stemBuffers.clear()
  if (masterGain) {
    try {
      masterGain.disconnect()
    } catch {
      // ignore
    }
    masterGain = null
  }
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

function getEffectiveStemGain(stemName) {
  const st = stemStates.value[stemName] || { muted: false, solo: false }
  if (st.muted) return 0.0
  if (hasAnySolo.value && !st.solo) return 0.0
  return 1.0
}

function updateLiveStemGains() {
  if (!audioCtx) return
  const now = audioCtx.currentTime
  for (const [stemName, nodes] of activeNodes.entries()) {
    const target = getEffectiveStemGain(stemName)
    nodes.gain.gain.cancelScheduledValues(now)
    nodes.gain.gain.setTargetAtTime(target, now, 0.01)
  }
}

function startRafLoop() {
  stopRafLoop()
  const tick = () => {
    if (!isPlaying.value || !audioCtx) return
    const elapsed = Math.max(0, audioCtx.currentTime - playbackStartedAtCtx)
    if (durationSec.value > 0 && elapsed >= durationSec.value) {
      stopPlayback(true)
      return
    }
    currentTimeSec.value = Math.min(elapsed, durationSec.value || elapsed)
    rafId = requestAnimationFrame(tick)
  }
  rafId = requestAnimationFrame(tick)
}

function startNodesAt(offsetSec) {
  const ctx = ensureAudioContext()
  disconnectActiveNodes()

  const now = ctx.currentTime
  const safeOffset = Math.max(0, Math.min(offsetSec, Math.max(0, durationSec.value - 0.01)))

  for (const stem of stems.value) {
    const buf = stemBuffers.get(stem.name)
    if (!buf || safeOffset >= buf.duration) continue

    const source = ctx.createBufferSource()
    source.buffer = buf

    const gain = ctx.createGain()
    const targetGain = getEffectiveStemGain(stem.name)
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(targetGain, now + 0.005)

    source.connect(gain)
    gain.connect(masterGain)
    source.start(now, safeOffset)

    activeNodes.set(stem.name, { source, gain })
  }

  playbackStartedAtCtx = now - safeOffset
  pausedOffsetSec = safeOffset
  currentTimeSec.value = safeOffset
  isPlaying.value = true
  startRafLoop()
}

function togglePlayPause() {
  if (isLoadingBuffers.value || stemBuffers.size === 0) return
  if (isPlaying.value) {
    pausedOffsetSec = currentTimeSec.value
    stopPlayback(false)
  } else {
    const startAt = currentTimeSec.value >= durationSec.value ? 0 : currentTimeSec.value
    startNodesAt(startAt)
  }
}

function handleStopClick() {
  stopPlayback(true)
}

function handleSeekInput(e) {
  const next = Number(e.target.value)
  if (!Number.isFinite(next)) return
  const clamped = Math.max(0, Math.min(next, durationSec.value || 0))
  currentTimeSec.value = clamped
  pausedOffsetSec = clamped
  if (isPlaying.value) {
    startNodesAt(clamped)
  }
}

function toggleStemMute(stemName) {
  const current = stemStates.value[stemName] || { muted: false, solo: false }
  stemStates.value = {
    ...stemStates.value,
    [stemName]: { ...current, muted: !current.muted }
  }
  updateLiveStemGains()
}

function toggleStemSolo(stemName) {
  const current = stemStates.value[stemName] || { muted: false, solo: false }
  stemStates.value = {
    ...stemStates.value,
    [stemName]: { ...current, solo: !current.solo }
  }
  updateLiveStemGains()
}

async function loadAllStemBuffers(stemsList) {
  const token = ++loadToken
  stopPlayback(true)
  stemBuffers.clear()
  bufferError.value = ''

  if (!Array.isArray(stemsList) || stemsList.length === 0) {
    durationSec.value = 0
    return
  }

  // Preserve or initialize Solo/Mute states
  const nextStates = {}
  for (const s of stemsList) {
    nextStates[s.name] = stemStates.value[s.name] || { muted: false, solo: false }
  }
  stemStates.value = nextStates

  isLoadingBuffers.value = true
  try {
    const ctx = ensureAudioContext()
    const entries = await Promise.all(
      stemsList.map(async (stem) => {
        const streamUrl = stem.previewAudioUrl || stem.audioUrl
        if (!streamUrl) return [stem.name, null]
        const res = await fetch(streamUrl, { cache: 'no-store' })
        if (!res.ok) {
          throw new Error(`Gagal memuat stem ${stem.name} (HTTP ${res.status})`)
        }
        const arr = await res.arrayBuffer()
        const decoded = await ctx.decodeAudioData(arr)
        return [stem.name, decoded]
      })
    )

    if (token !== loadToken) return

    let maxDur = 0
    for (const [name, buf] of entries) {
      if (buf) {
        stemBuffers.set(name, buf)
        if (buf.duration > maxDur) maxDur = buf.duration
      }
    }
    if (maxDur === 0) {
      maxDur = Math.max(0, ...stemsList.map((s) => Number(s.durationSec || 0)))
    }
    durationSec.value = maxDur
  } catch (err) {
    if (token !== loadToken) return
    bufferError.value = err.message || 'Gagal memuat pratinjau audio stem.'
  } finally {
    if (token === loadToken) {
      isLoadingBuffers.value = false
    }
  }
}

watch(
  () => [
    workbenchStore.job?.jobId,
    workbenchStore.job?.status,
    (workbenchStore.job?.stems || []).map((s) => `${s.name}:${s.storageKey}`).join('|')
  ],
  ([jobId, status]) => {
    if (jobId && status === 'COMPLETED' && stems.value.length > 0) {
      loadAllStemBuffers(stems.value)
    } else if (!jobId) {
      disposeAudio()
    }
  },
  { immediate: true }
)

watch(
  () => workbenchStore.activeTab,
  (tab) => {
    if (tab !== 'separator' && isPlaying.value) {
      pausedOffsetSec = currentTimeSec.value
      stopPlayback(false)
    }
  }
)

function handleOpenInSplitter(stem) {
  stopPlayback(false)
  workbenchStore.openStemInSplitter(stem)
}

async function handleDownloadSingleStem(stem) {
  if (!stem?.name) return
  downloadingStemName.value = stem.name
  try {
    await workbenchStore.downloadStem(stem.name, workbenchStore.downloadFormat)
  } catch {
    // Store displays error
  } finally {
    downloadingStemName.value = null
  }
}

async function handleDownloadZip() {
  stopPlayback(false)
  try {
    await workbenchStore.downloadZip()
  } catch {
    // Store displays error
  }
}

async function handleSendToStudio() {
  stopPlayback(false)
  try {
    await workbenchStore.sendToStudio()
    router.push('/dashboard')
  } catch {
    // Store displays error
  }
}

onUnmounted(() => {
  disposeAudio()
})

defineExpose({
  stopPlayback: () => stopPlayback(false)
})
