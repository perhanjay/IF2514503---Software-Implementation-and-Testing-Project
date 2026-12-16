
import { ref, computed, nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import axios from 'axios'
import { io } from 'socket.io-client'
import {
  Plus,
  RefreshCw,
  Pencil,
  Check,
  X,
  Trash2,
  FileText,
  Download,
  PlayCircle,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  ArrowRight,
  Music2,
  Activity,
  Headphones
} from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import UploadSessionModal from './UploadSessionModal.vue'
import TrackClassificationCard from '../components/TrackClassificationCard.vue'
import HealthScoreGauge from '../components/HealthScoreGauge.vue'
import DiagnosticTrackCard from '../components/DiagnosticTrackCard.vue'
import MultitrackAuditionPanel from '../components/audio/MultitrackAuditionPanel.vue'
import DeleteSessionModal from '../components/workspace/DeleteSessionModal.vue'
import CustomRepairModal from '../components/workspace/CustomRepairModal.vue'
import InsufficientTokenModal from '../components/workspace/InsufficientTokenModal.vue'
import RetroSelect from '../components/ui/RetroSelect.vue'
import { useAuthStore } from '../stores/auth'
import { useStemAudioPlayer } from '../composables/useStemAudioPlayer'
import { isGuestUser } from '../utils/guest'

const router = useRouter()
const authStore = useAuthStore()
const stemPlayer = useStemAudioPlayer()

const isGuest = computed(() => isGuestUser(authStore.user))

const walletDetails = ref(null)
const claiming = ref(false)
const claimMsg = ref('')
const claimError = ref('')

const expandedSessions = ref({})
const activeStepTab = ref({})
const classificationDetailsOpen = ref({})
const diagnosticDetailsOpen = ref({})

const classifyingSessionId = ref(null)
const pairTrackA = ref('')
const pairTrackB = ref('')
const pairType = ref('MIC_PAIR')
const isPairing = ref(false)
const finalizingSessionId = ref(null)

const pairTypeOptions = [
  { label: 'Pasangan Mic (Kick In/Sub)', value: 'MIC_PAIR' },
  { label: 'Snare Top / Bottom', value: 'DRUM_TOP_BOTTOM' },
  { label: 'Bass DI / Amp', value: 'BASS_DI_MIC' },
  { label: 'Stereo Split (L/R)', value: 'STEREO_SPLIT' }
]

const studioExportFormatOptions = [
  { label: 'FLAC 24-bit (Lossless)', value: 'flac24' },
  { label: 'WAV 24-bit PCM', value: 'wav24' },
  { label: 'MP3 320 kbps', value: 'mp3_320' }
]
const sessionDownloadFormat = ref({})
const sessionJobProgress = ref({})

let studioSocket = null
const pendingJobWaiters = new Map()

function getSessionDownloadFormat(sessionId) {
  return sessionDownloadFormat.value[sessionId] || 'flac24'
}

function setSessionDownloadFormat(sessionId, format) {
  sessionDownloadFormat.value[sessionId] = format || 'flac24'
}

function resolvePendingJob(sessionId, payload) {
  const waiter = pendingJobWaiters.get(sessionId)
  if (!waiter) return
  clearInterval(waiter.pollTimer)
  clearTimeout(waiter.timeoutTimer)
  pendingJobWaiters.delete(sessionId)
  waiter.resolve(payload)
}

function rejectPendingJob(sessionId, message) {
  const waiter = pendingJobWaiters.get(sessionId)
  if (!waiter) return
  clearInterval(waiter.pollTimer)
  clearTimeout(waiter.timeoutTimer)
  pendingJobWaiters.delete(sessionId)
  waiter.reject(new Error(message || 'Pemrosesan sesi audio gagal'))
}

function ensureStudioSocket() {
  if (typeof window === 'undefined' || !authStore.token || studioSocket) return
  try {
    studioSocket = io(window.location.origin, {
      auth: { token: authStore.token },
      transports: ['websocket', 'polling']
    })

    studioSocket.on('session:progress', (payload) => {
      if (!payload?.sessionId) return
      sessionJobProgress.value[payload.sessionId] = {
        operation: payload.operation || null,
        status: payload.status || 'PROCESSING',
        progress: Number(payload.progress ?? 0),
        step: payload.step || 'PROCESSING',
        message: payload.message || ''
      }
    })

    studioSocket.on('session:completed', (payload) => {
      if (!payload?.sessionId) return
      sessionJobProgress.value[payload.sessionId] = {
        operation: payload.operation || null,
        status: 'COMPLETED',
        progress: 100,
        step: 'COMPLETED',
        message: payload.message || 'Selesai'
      }
      resolvePendingJob(payload.sessionId, payload)
    })

    studioSocket.on('session:failed', (payload) => {
      if (!payload?.sessionId) return
      delete sessionJobProgress.value[payload.sessionId]
      rejectPendingJob(payload.sessionId, payload.error || payload.message || 'Pemrosesan sesi gagal')
    })
  } catch (err) {
    console.warn('Socket.IO Studio listener fallback ke polling:', err?.message)
  }
}

function cleanupStudioSocket() {
  for (const [, waiter] of pendingJobWaiters.entries()) {
    clearInterval(waiter.pollTimer)
    clearTimeout(waiter.timeoutTimer)
  }
  pendingJobWaiters.clear()
  if (studioSocket) {
    studioSocket.disconnect()
    studioSocket = null
  }
}

function waitForSessionCompletion(sessionId) {
  ensureStudioSocket()
  return new Promise((resolve, reject) => {
    const existing = pendingJobWaiters.get(sessionId)
    if (existing) {
      clearInterval(existing.pollTimer)
      clearTimeout(existing.timeoutTimer)
      pendingJobWaiters.delete(sessionId)
    }

    let isPollingStatus = false
    const pollJobStatus = async () => {
      if (isPollingStatus || !pendingJobWaiters.has(sessionId)) return
      isPollingStatus = true
      try {
        const res = await axios.get(`/api/v1/sessions/${sessionId}/job-status`)
        const data = res.data
        if (!data) return
        if (data.status === 'COMPLETED') {
          resolvePendingJob(sessionId, data)
        } else if (data.status === 'FAILED') {
          rejectPendingJob(sessionId, data.error || data.message || 'Pemrosesan sesi gagal')
        } else {
          sessionJobProgress.value[sessionId] = {
            operation: data.operation || null,
            status: data.status || 'PROCESSING',
            progress: Number(data.progress ?? 0),
            step: data.step || 'PROCESSING',
            message: data.message || ''
          }
        }
      } catch {
        // Keep trying until timeout or socket completion event
      } finally {
        isPollingStatus = false
      }
    }

    const pollIntervalMs = studioSocket?.connected ? 4000 : 1500
    const pollTimer = setInterval(pollJobStatus, pollIntervalMs)
    const timeoutTimer = setTimeout(() => {
      rejectPendingJob(sessionId, 'Waktu tunggu pemrosesan sesi habis. Silakan muat ulang status sesi.')
    }, 300000)

    pendingJobWaiters.set(sessionId, { resolve, reject, pollTimer, timeoutTimer })
  })
}

const diagnosingSessionId = ref(null)
const diagnosticResults = ref({})

const editingSessionId = ref(null)
const editTitleInput = ref('')
const isSavingTitle = ref(false)

const sessionToDelete = ref(null)
const isDeletingSession = ref(false)

const repairingSessionId = ref(null)
const showCustomRepairModal = ref(false)
const activeRepairSession = ref(null)
const customRepairSettings = ref({})

const auditionDetailsOpen = ref({})

const sessions = ref([])
const showUploadModal = ref(false)
const verifyingSessionId = ref(null)
const verificationResult = ref(null)

const notification = ref(null)
let notificationTimeout = null

const insufficientTokenOpen = ref(false)
const insufficientTokenMessage = ref('')

function notify(message, type = 'info') {
  if (notificationTimeout) clearTimeout(notificationTimeout)
  notification.value = { message, type }
  notificationTimeout = setTimeout(() => {
    notification.value = null
  }, 5000)
}

function dismissNotification() {
  if (notificationTimeout) clearTimeout(notificationTimeout)
  notification.value = null
}

async function extractApiError(err, fallbackMsg) {
  let errorMsg = fallbackMsg
  if (err?.response?.data instanceof Blob) {
    try {
      const text = await err.response.data.text()
      const parsed = JSON.parse(text)
      if (parsed?.error) errorMsg = parsed.error
    } catch {
      // Keep fallback message when error payload is not valid JSON
    }
  } else if (err?.response?.data?.error) {
    errorMsg = err.response.data.error
  }
  return { status: err?.response?.status || null, errorMsg }
}

async function handleActionError(err, fallbackMsg) {
  const { status, errorMsg } = await extractApiError(err, fallbackMsg)
  if (status === 402) {
    showCustomRepairModal.value = false
    insufficientTokenMessage.value = errorMsg
    insufficientTokenOpen.value = true
    loadWallet()
  }
  notify(errorMsg, 'error')
}

function goToBillingFromModal() {
  insufficientTokenOpen.value = false
  router.push('/billing')
}

function goToRegisterFromModal() {
  insufficientTokenOpen.value = false
  router.push('/register')
}

async function loadWallet() {
  try {
    const res = await axios.get('/api/v1/wallet/details')
    walletDetails.value = res.data
    authStore.updateBalance(res.data.balance)
  } catch (err) {
    console.warn('Wallet not loaded', err)
  }
}

async function loadSessions() {
  try {
    const res = await axios.get('/api/v1/sessions')
    sessions.value = res.data.sessions
  } catch (err) {
    console.warn('Sessions not loaded', err)
  }
}

function upsertSessionInList(updatedSession) {
  if (!updatedSession?.id) return false
  const idx = sessions.value.findIndex((s) => s.id === updatedSession.id)
  if (idx !== -1) {
    sessions.value[idx] = updatedSession
  } else {
    sessions.value.unshift(updatedSession)
  }
  return true
}

async function handleClaimDaily() {
  if (isGuest.value) {
    notify('Silakan daftar akun atau masuk untuk mengklaim bonus token harian', 'info')
    router.push('/register')
    return
  }

  claimMsg.value = ''
  claimError.value = ''
  claiming.value = true
  try {
    const res = await axios.post('/api/v1/wallet/claim-daily')
    claimMsg.value = res.data.message
    await loadWallet()
  } catch (err) {
    claimError.value = err.response?.data?.error || 'Gagal klaim token harian'
  } finally {
    claiming.value = false
  }
}

async function handleVerify(session) {
  verifyingSessionId.value = session.id
  verificationResult.value = null
  try {
    const res = await axios.post(`/api/v1/sessions/${session.id}/verify-integrity`)
    verificationResult.value = {
      sessionId: session.id,
      ...res.data.verificationSummary
    }
  } catch (err) {
    await handleActionError(err, 'Gagal memverifikasi sinkronisasi sesi')
  } finally {
    verifyingSessionId.value = null
  }
}

function getTrackPairInfo(session, trackId) {
  if (!session?.trackPairs) return null
  return session.trackPairs.find(p => p.trackAId === trackId || p.trackBId === trackId)
}

function getPairedTrack(session, trackId) {
  const pair = getTrackPairInfo(session, trackId)
  if (!pair || !session.tracks) return null
  const otherId = pair.trackAId === trackId ? pair.trackBId : pair.trackAId
  return session.tracks.find(t => t.id === otherId)
}

function getTrackDiagnostic(session, track) {
  if (track?.diagnosticResult) return track.diagnosticResult
  const cached = diagnosticResults.value[session?.id]?.tracksDiagnostics
  if (!cached) return null
  return cached.find(t => t.trackId === track?.id) || null
}

function isSessionClassified(session) {
  return Boolean(session?.tracks?.some(t => t.detectedLabel))
}

function isSessionAudited(session) {
  return !(session?.healthScore === null && !session?.tracks?.some(t => t.diagnosticResult))
}

function getActiveStepTab(session) {
  const saved = activeStepTab.value[session.id]
  if (saved) return saved
  return isSessionAudited(session) ? 2 : 1
}

function scrollSessionToTop(sessionId) {
  nextTick(() => {
    const el = document.getElementById(`session-card-${sessionId}`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  })
}

function setActiveStepTab(sessionId, step) {
  activeStepTab.value[sessionId] = step
  if (step === 1) {
    classificationDetailsOpen.value[sessionId] = true
  } else if (step === 2) {
    diagnosticDetailsOpen.value[sessionId] = true
  } else if (step === 3) {
    auditionInitialized.value[sessionId] = true
    auditionDetailsOpen.value[sessionId] = true
  }
}

async function handleClassify(session) {
  classifyingSessionId.value = session.id
  sessionJobProgress.value[session.id] = {
    operation: 'CLASSIFY',
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean klasifikasi AI...'
  }
  try {
    const res = await axios.post(`/api/v1/sessions/${session.id}/classify`)
    const result = (res.status === 202 || res.data?.status === 'QUEUED')
      ? await waitForSessionCompletion(session.id)
      : res.data
    expandedSessions.value[session.id] = true
    setActiveStepTab(session.id, 1)
    if (!upsertSessionInList(result?.session)) {
      await loadSessions()
    }
    scrollSessionToTop(session.id)
  } catch (err) {
    await handleActionError(err, 'Gagal menjalankan klasifikasi AI')
  } finally {
    delete sessionJobProgress.value[session.id]
    classifyingSessionId.value = null
  }
}

async function handleUpdateTrackLabel(sessionId, { trackId, label }) {
  try {
    const res = await axios.patch(`/api/v1/sessions/${sessionId}/tracks/${trackId}/label`, { label })
    const sessionObj = sessions.value.find((s) => s.id === sessionId)
    const trackObj = sessionObj?.tracks?.find((t) => t.id === trackId)
    if (trackObj) {
      trackObj.instrumentLabel = res.data?.track?.instrumentLabel ?? label
    } else {
      await loadSessions()
    }
  } catch (err) {
    notify('Gagal memperbarui label trek', 'error')
  }
}

async function handleUnpair(sessionId, pairId) {
  if (!pairId) return
  try {
    await axios.delete(`/api/v1/sessions/${sessionId}/pairs/${pairId}`)
    const sessionObj = sessions.value.find((s) => s.id === sessionId)
    if (sessionObj?.trackPairs) {
      sessionObj.trackPairs = sessionObj.trackPairs.filter((p) => p.id !== pairId)
    } else {
      await loadSessions()
    }
  } catch (err) {
    notify('Gagal melepas pasangan trek', 'error')
  }
}

async function handleCreatePair(sessionId) {
  if (!pairTrackA.value || !pairTrackB.value) {
    notify('Pilih kedua trek audio yang ingin dihubungkan', 'info')
    return
  }
  if (pairTrackA.value === pairTrackB.value) {
    notify('Trek A dan Trek B tidak boleh sama', 'error')
    return
  }
  isPairing.value = true
  try {
    const res = await axios.post(`/api/v1/sessions/${sessionId}/pairs`, {
      trackAId: pairTrackA.value,
      trackBId: pairTrackB.value,
      pairType: pairType.value
    })
    pairTrackA.value = ''
    pairTrackB.value = ''
    const sessionObj = sessions.value.find((s) => s.id === sessionId)
    if (sessionObj && res.data?.pair) {
      sessionObj.trackPairs = [...(sessionObj.trackPairs || []), res.data.pair]
    } else {
      await loadSessions()
    }
  } catch (err) {
    notify(err.response?.data?.error || 'Gagal membuat pasangan trek', 'error')
  } finally {
    isPairing.value = false
  }
}

async function handleFinalizeClassification(sessionId) {
  finalizingSessionId.value = sessionId
  try {
    const res = await axios.post(`/api/v1/sessions/${sessionId}/finalize-classification`)
    upsertSessionInList(res.data?.session)
    classificationDetailsOpen.value[sessionId] = false
    setActiveStepTab(sessionId, 2)
    scrollSessionToTop(sessionId)
    const sessionObj = sessions.value.find(s => s.id === sessionId)
    if (sessionObj) {
      await handleDiagnose(sessionObj)
    } else {
      await loadSessions()
    }
  } catch (err) {
    notify('Gagal mengonfirmasi klasifikasi', 'error')
  } finally {
    finalizingSessionId.value = null
  }
}

async function handleDiagnose(session) {
  diagnosingSessionId.value = session.id
  sessionJobProgress.value[session.id] = {
    operation: 'DIAGNOSE',
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean pemindaian DSP...'
  }
  try {
    const res = await axios.post(`/api/v1/sessions/${session.id}/diagnose`)
    const result = (res.status === 202 || res.data?.status === 'QUEUED')
      ? await waitForSessionCompletion(session.id)
      : res.data
    diagnosticResults.value[session.id] = result
    expandedSessions.value[session.id] = true
    setActiveStepTab(session.id, 2)
    if (!upsertSessionInList(result?.session)) {
      await loadSessions()
    }
    scrollSessionToTop(session.id)
  } catch (err) {
    await handleActionError(err, 'Gagal menjalankan pemindaian diagnostik DSP')
  } finally {
    delete sessionJobProgress.value[session.id]
    diagnosingSessionId.value = null
  }
}

async function applyRepairResult(sessionId, result, trackCount, defaultMessage) {
  notify(result?.message || defaultMessage, 'success')
  if (result?.session) {
    const idx = sessions.value.findIndex(s => s.id === sessionId)
    if (idx !== -1) sessions.value[idx] = result.session
  }
  if (diagnosticResults.value[sessionId]) {
    diagnosticResults.value[sessionId].sessionHealth = {
      health_score: result?.session?.healthScore || result?.sessionHealth?.health_score || 98,
      session_rating: 'EXCELLENT',
      rating_label: 'Optimal & Siap Mix',
      total_tracks: trackCount || 0,
      clean_tracks: trackCount || 0,
      warning_tracks: 0,
      critical_tracks: 0,
      estimated_tokens: 0
    }
    if (diagnosticResults.value[sessionId].tracksDiagnostics) {
      for (const diag of diagnosticResults.value[sessionId].tracksDiagnostics) {
        diag.healthStatus = 'Clean'
        diag.hasClipping = false
        diag.hasDcOffset = false
        diag.hasSubRumble = false
        diag.hasPolarityInvert = false
        diag.hasCombFiltering = false
        diag.hasFakeStereo = false
      }
    }
  }

  const updated = upsertSessionInList(result?.session)
  if (!updated) {
    await loadSessions()
  }
  await loadWallet()
  scrollSessionToTop(sessionId)
}

async function handleRepairAuto(session) {
  if (!session) return
  repairingSessionId.value = session.id
  sessionJobProgress.value[session.id] = {
    operation: 'REPAIR',
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean perbaikan audio DSP...'
  }
  try {
    const res = await axios.post(`/api/v1/sessions/${session.id}/repair-auto`)
    const result = (res.status === 202 || res.data?.status === 'QUEUED')
      ? await waitForSessionCompletion(session.id)
      : res.data
    await applyRepairResult(
      session.id,
      result,
      session.tracks?.length || 0,
      'Perbaikan otomatis DSP audio berhasil diterapkan!'
    )
  } catch (err) {
    await handleActionError(err, 'Gagal menerapkan perbaikan audio')
    await loadWallet().catch(() => {})
  } finally {
    delete sessionJobProgress.value[session.id]
    repairingSessionId.value = null
  }
}

function openCustomRepairModal(session) {
  activeRepairSession.value = session
  const settings = {}
  for (const t of (session.tracks || [])) {
    const diag = getTrackDiagnostic(session, t) || {}
    settings[t.id] = {
      flipPolarity: Boolean(diag.hasPolarityInvert),
      alignDelay: Boolean(diag.hasCombFiltering),
      fixFakeStereo: Boolean(diag.hasFakeStereo),
      removeDcOffset: Boolean(diag.hasDcOffset),
      filterSubRumble: Boolean(diag.hasSubRumble),
      gainStaging: Boolean(diag.hasClipping || (diag.truePeakDbfs && diag.truePeakDbfs > -1.0))
    }
  }
  customRepairSettings.value = settings
  showCustomRepairModal.value = true
}

async function handleRepairCustom() {
  if (!activeRepairSession.value) return
  const sessionId = activeRepairSession.value.id
  const trackCount = activeRepairSession.value.tracks?.length || 0
  repairingSessionId.value = sessionId
  sessionJobProgress.value[sessionId] = {
    operation: 'REPAIR',
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean perbaikan kustom DSP...'
  }
  try {
    const res = await axios.post(`/api/v1/sessions/${sessionId}/repair-custom`, {
      customSettings: customRepairSettings.value
    })
    showCustomRepairModal.value = false
    const result = (res.status === 202 || res.data?.status === 'QUEUED')
      ? await waitForSessionCompletion(sessionId)
      : res.data
    await applyRepairResult(
      sessionId,
      result,
      trackCount,
      'Perbaikan kustom DSP audio berhasil diterapkan!'
    )
  } catch (err) {
    await handleActionError(err, 'Gagal menerapkan perbaikan kustom')
    await loadWallet().catch(() => {})
  } finally {
    delete sessionJobProgress.value[sessionId]
    repairingSessionId.value = null
  }
}

const downloadingZipId = ref(null)
const downloadingPdfId = ref(null)

async function handleDownloadZip(session) {
  if (!session) return
  downloadingZipId.value = session.id
  const format = getSessionDownloadFormat(session.id)
  try {
    const res = await axios.get(`/api/v1/sessions/${session.id}/download`, {
      params: { format },
      responseType: 'blob'
    })
    const blob = new Blob([res.data], { type: 'application/zip' })
    const url = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url

    let filename = `Polaris_Session_${(session.title || 'Session').replace(/[^a-zA-Z0-9_\-\.]/g, '_')}_Repaired.zip`
    const disposition = res.headers['content-disposition']
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename="?([^";]+)"?/)
      if (match && match[1]) filename = match[1]
    }

    link.setAttribute('download', filename)
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.URL.revokeObjectURL(url)
    notify('Berkas arsip stem perbaikan (ZIP) berhasil diunduh.', 'success')
  } catch (err) {
    await handleActionError(err, 'Gagal mengunduh berkas ZIP hasil perbaikan')
  } finally {
    downloadingZipId.value = null
  }
}

async function handleDownloadReport(session) {
  if (!session) return
  downloadingPdfId.value = session.id
  try {
    const res = await axios.get(`/api/v1/sessions/${session.id}/report`, {
      responseType: 'blob'
    })
    const blob = new Blob([res.data], { type: 'application/pdf' })
    const url = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url

    let filename = `Polaris_Audit_${(session.title || 'Session').replace(/[^a-zA-Z0-9_\-\.]/g, '_')}.pdf`
    const disposition = res.headers['content-disposition']
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename="?([^";]+)"?/)
      if (match && match[1]) filename = match[1]
    }

    link.setAttribute('download', filename)
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.URL.revokeObjectURL(url)
    await loadWallet()
    notify('Dokumen laporan audit PDF resmi berhasil diunduh.', 'success')
  } catch (err) {
    await handleActionError(err, 'Gagal mengunduh laporan audit PDF')
  } finally {
    downloadingPdfId.value = null
  }
}

const auditionInitialized = ref({})

function isAuditionDetailsOpen(sessionId) {
  return Boolean(auditionDetailsOpen.value[sessionId])
}

function openAuditionSection(session) {
  if (!session) return
  expandedSessions.value[session.id] = true
  setActiveStepTab(session.id, 3)
  scrollSessionToTop(session.id)
}

function countTrackChannels(session) {
  const stereo = session?.tracks?.filter(t => t.isStereo).length || 0
  const mono = session?.tracks?.filter(t => !t.isStereo).length || 0
  return { stereo, mono }
}

function isSessionExpanded(sessionId) {
  if (expandedSessions.value[sessionId] !== undefined) {
    return expandedSessions.value[sessionId]
  }
  return true
}

function toggleSession(sessionId) {
  expandedSessions.value[sessionId] = !isSessionExpanded(sessionId)
}

function startRename(session) {
  editingSessionId.value = session.id
  editTitleInput.value = session.title
}

function cancelRename() {
  editingSessionId.value = null
  editTitleInput.value = ''
}

async function saveRename(sessionId) {
  const trimmed = editTitleInput.value.trim()
  if (!trimmed) {
    notify('Judul sesi tidak boleh kosong', 'error')
    return
  }
  isSavingTitle.value = true
  try {
    await axios.patch(`/api/v1/sessions/${sessionId}/title`, { title: trimmed })
    const session = sessions.value.find(s => s.id === sessionId)
    if (session) session.title = trimmed
    editingSessionId.value = null
    notify('Judul sesi berhasil diperbarui', 'success')
  } catch (err) {
    notify(err.response?.data?.error || 'Gagal mengubah judul sesi', 'error')
  } finally {
    isSavingTitle.value = false
  }
}

function confirmDeleteSession(session) {
  sessionToDelete.value = session
}

async function handleDeleteSession() {
  if (!sessionToDelete.value) return
  isDeletingSession.value = true
  const id = sessionToDelete.value.id
  try {
    await axios.delete(`/api/v1/sessions/${id}`)
    notify('Sesi multitrack berhasil dihapus', 'success')
    sessionToDelete.value = null
    sessions.value = sessions.value.filter((s) => s.id !== id)
    delete diagnosticResults.value[id]
  } catch (err) {
    notify(err.response?.data?.error || 'Gagal menghapus sesi', 'error')
  } finally {
    isDeletingSession.value = false
  }
}

function getSessionHealthData(session) {
  if (session.status === 'REPAIRED') {
    const score = session.healthScore ?? 98
    let rating = 'EXCELLENT'
    let label = 'Optimal & Siap Mix'
    if (score < 65) {
      rating = 'CRITICAL'
      label = 'Kritis & Butuh Perbaikan Fasa'
    } else if (score < 90) {
      rating = 'WARNING'
      label = 'Perlu Penyesuaian'
    }

    const tracks = session.tracks || []
    return {
      health_score: score,
      session_rating: rating,
      rating_label: label,
      total_tracks: tracks.length,
      clean_tracks: tracks.length,
      warning_tracks: 0,
      critical_tracks: 0,
      estimated_tokens: 0
    }
  }

  const cached = diagnosticResults.value[session.id]?.sessionHealth
  if (cached) return cached

  const tracks = session.tracks || []
  const cleanCount = tracks.filter(t => t.diagnosticResult?.healthStatus === 'Clean').length
  const warningCount = tracks.filter(t => t.diagnosticResult?.healthStatus === 'Warning').length
  const criticalCount = tracks.filter(t => t.diagnosticResult?.healthStatus === 'Critical').length
  const score = session.healthScore ?? 100

  let rating = 'EXCELLENT'
  let label = 'Optimal & Siap Mix'
  if (score < 65) {
    rating = 'CRITICAL'
    label = 'Kritis & Butuh Perbaikan Fasa'
  } else if (score < 90) {
    rating = 'WARNING'
    label = 'Perlu Penyesuaian'
  }

  return {
    health_score: score,
    session_rating: rating,
    rating_label: label,
    total_tracks: tracks.length,
    clean_tracks: cleanCount,
    warning_tracks: warningCount,
    critical_tracks: criticalCount,
    estimated_tokens: session.estimatedTokens || 5
  }
}

const sessionFolderTabs = [
  {
    step: 1,
    num: '01',
    label: 'Klasifikasi & Pasangan',
    glassBg: 'rgba(32, 175, 255, 0.86)'
  },
  {
    step: 2,
    num: '02',
    label: 'Audit Diagnostik DSP',
    glassBg: 'rgba(255, 218, 64, 0.90)'
  },
  {
    step: 3,
    num: '03',
    label: 'Studio Audisi A/B',
    glassBg: 'rgba(90, 211, 99, 0.86)'
  }
]

function getActiveFolderMeta(session) {
  const step = getActiveStepTab(session)
  return sessionFolderTabs.find(t => t.step === step) || sessionFolderTabs[0]
}

function handleFolderTabKeyDown(e, sessionId, currentStep) {
  let targetStep = null
  if (e.key === 'ArrowRight') {
    targetStep = currentStep === 3 ? 1 : currentStep + 1
  } else if (e.key === 'ArrowLeft') {
    targetStep = currentStep === 1 ? 3 : currentStep - 1
  } else if (e.key === 'Home') {
    targetStep = 1
  } else if (e.key === 'End') {
    targetStep = 3
  }
  if (!targetStep) return
  e.preventDefault()
  setActiveStepTab(sessionId, targetStep)
  const el = document.getElementById(`session-tab-${sessionId}-${targetStep}`)
  if (el) el.focus()
}

function getSessionStatusPill(session) {
  if (session.status === 'UPLOADING') {
    return {
      label: 'Unggahan Tertunda',
      classes: 'bg-[#f1f0eb] text-[#60605e] border-[#111111] shadow-[1px_1.5px_0_#111111]'
    }
  }
  if (session.status === 'REPAIRED') {
    return {
      label: 'Siap Mixing',
      classes: 'bg-[#5ad363] text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
    }
  }
  if (isSessionAudited(session)) {
    const score = getSessionHealthData(session).health_score
    return {
      label: `Audit ${Math.round(score)}/100`,
      classes: score >= 90
        ? 'bg-[#5ad363] text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
        : score >= 65
          ? 'bg-[#ffda40] text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
          : 'bg-[#ff82c2] text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
    }
  }
  if (isSessionClassified(session)) {
    return {
      label: 'Terklasifikasi',
      classes: 'bg-[#87d7ff] text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
    }
  }
  return {
    label: 'Sesi Baru',
    classes: 'bg-white text-[#111111] border-[#111111] shadow-[1px_1.5px_0_#111111]'
  }
}

function onSessionUploaded(uploadedSession) {
  showUploadModal.value = false
  if (!upsertSessionInList(uploadedSession)) {
    loadSessions()
    return
  }
  expandedSessions.value[uploadedSession.id] = true
}

onMounted(async () => {
  if (!authStore.isAuthenticated) {
    try {
      const res = await axios.post('/api/v1/auth/guest-session')
      authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    } catch (err) {
      console.warn('Guest initialization failed', err)
    }
  } else {
    await authStore.fetchMe()
  }
  await loadWallet()
  await loadSessions()
  ensureStudioSocket()
})

onUnmounted(() => {
  cleanupStudioSocket()
  stemPlayer.cleanup()
  if (notificationTimeout) clearTimeout(notificationTimeout)
})
