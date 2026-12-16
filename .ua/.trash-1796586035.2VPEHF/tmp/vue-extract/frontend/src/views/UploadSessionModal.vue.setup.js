
import { ref, computed, onMounted, onUnmounted } from 'vue'
import axios from 'axios'
import { uploadFileToPresignedUrl, classifySelectedSessionFiles, inferAudioContentType } from '../utils/presignedUpload.js'

const emit = defineEmits(['close', 'uploaded'])

const sessionTitle = ref('')
const selectedFiles = ref([])
const fileEntries = ref([])
const activeSessionId = ref(null)
const activeMode = ref(null)
const isDragging = ref(false)
const uploading = ref(false)
const finalizing = ref(false)
const zipProgress = ref(0)
const errorMsg = ref('')
const UPLOAD_CONCURRENCY = 4
let uploadGeneration = 0

const hasFailedEntries = computed(() => fileEntries.value.some((entry) => entry.status === 'failed'))
const allEntriesUploaded = computed(() => (
  fileEntries.value.length > 0 && fileEntries.value.every((entry) => entry.status === 'uploaded')
))

const uploadProgress = computed(() => {
  if (activeMode.value === 'zip') {
    return zipProgress.value
  }
  const totalBytes = fileEntries.value.reduce((sum, entry) => sum + (entry.size || 0), 0)
  if (!totalBytes) return 0
  const loadedBytes = fileEntries.value.reduce((sum, entry) => sum + (entry.loadedBytes || 0), 0)
  return Math.min(100, Math.round((loadedBytes / totalBytes) * 100))
})

function cleanupAbandonedActiveSession() {
  const sessionId = activeSessionId.value
  if (!sessionId) return
  activeSessionId.value = null
  if (typeof axios.delete === 'function') {
    axios.delete(`/api/v1/sessions/${sessionId}`).catch(() => {})
  }
}

function closeModal() {
  if (uploading.value) return
  cleanupAbandonedActiveSession()
  emit('close')
}

function handleKeyDown(e) {
  if (e.key === 'Escape' && !uploading.value) {
    closeModal()
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown)
})

function applyFileSelection(files) {
  const list = Array.from(files || [])
  if (!list.length) return
  uploadGeneration += 1
  cleanupAbandonedActiveSession()
  selectedFiles.value = list
  fileEntries.value = list.map((file, idx) => ({
    key: `${idx}-${file.name}-${file.size}`,
    file,
    name: file.name,
    size: file.size || 0,
    loadedBytes: 0,
    status: 'queued',
    trackId: null,
    uploadUrl: null,
    contentType: inferAudioContentType(file),
    error: ''
  }))
  activeMode.value = null
  zipProgress.value = 0
  errorMsg.value = ''
}

function handleFileSelect(e) {
  applyFileSelection(e.target.files)
}

function handleDrop(e) {
  isDragging.value = false
  applyFileSelection(e.dataTransfer.files)
}

function resetAllEntriesForFreshSession(failedEntry, message) {
  uploadGeneration += 1
  cleanupAbandonedActiveSession()
  for (const item of fileEntries.value) {
    item.loadedBytes = 0
    item.trackId = null
    item.uploadUrl = null
    item.status = item === failedEntry ? 'failed' : 'queued'
    item.error = item === failedEntry ? message : ''
  }
}

async function uploadSingleEntry(entry, generation = uploadGeneration) {
  entry.status = 'uploading'
  entry.error = ''
  entry.loadedBytes = 0

  try {
    await uploadFileToPresignedUrl({
      file: entry.file,
      uploadUrl: entry.uploadUrl,
      contentType: entry.contentType,
      onProgress: ({ loaded }) => {
        if (generation === uploadGeneration) {
          entry.loadedBytes = loaded
        }
      }
    })
    if (generation !== uploadGeneration) {
      return { ok: false, expired: true, message: '' }
    }
    entry.loadedBytes = entry.size
    entry.status = 'uploaded'
    return { ok: true, expired: false }
  } catch (err) {
    const message = err?.message || `Gagal mengunggah ${entry.name}`
    if (err?.isExpired) {
      if (generation === uploadGeneration) {
        resetAllEntriesForFreshSession(entry, message)
      }
      return { ok: false, expired: true, message }
    }
    if (generation !== uploadGeneration) {
      return { ok: false, expired: true, message: '' }
    }
    entry.loadedBytes = 0
    entry.status = 'failed'
    entry.error = message
    return { ok: false, expired: false, message }
  }
}

async function finalizeDirectSession() {
  finalizing.value = true
  try {
    const res = await axios.post(`/api/v1/sessions/${activeSessionId.value}/complete-upload`)
    activeSessionId.value = null
    emit('uploaded', res.data.session)
  } finally {
    finalizing.value = false
  }
}

async function initDirectSession() {
  for (const entry of fileEntries.value) {
    if (entry.status !== 'uploaded') {
      entry.loadedBytes = 0
    }
  }
  const initRes = await axios.post('/api/v1/sessions/upload-init', {
    title: sessionTitle.value || 'New Mixing Session',
    files: fileEntries.value.map((entry) => ({
      name: entry.name,
      size: entry.size,
      type: entry.contentType
    }))
  })

  activeSessionId.value = initRes.data.session.id
  const urls = initRes.data.presignedUrls || []
  fileEntries.value.forEach((entry, index) => {
    const matched = urls[index] || urls.find((u) => u.fileName === entry.name)
    if (matched) {
      entry.trackId = matched.trackId
      entry.uploadUrl = matched.uploadUrl
      entry.contentType = matched.contentType || entry.contentType
    }
  })
}

async function uploadEntriesAndFinalize(targetEntries) {
  let expiredTriggered = false
  let expiredMessage = ''
  const generation = uploadGeneration
  const concurrency = Math.max(1, Math.min(UPLOAD_CONCURRENCY, targetEntries.length))
  let nextIndex = 0

  async function runWorker() {
    while (true) {
      if (expiredTriggered || generation !== uploadGeneration) return
      const idx = nextIndex
      nextIndex += 1
      if (idx >= targetEntries.length) return
      const entry = targetEntries[idx]
      const outcome = await uploadSingleEntry(entry, generation)
      if (outcome.expired && !expiredTriggered) {
        expiredTriggered = true
        expiredMessage = outcome.message
        return
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()))

  if (expiredTriggered) {
    errorMsg.value = `${expiredMessage} Sesi baru akan dibuat untuk seluruh berkas saat Anda mengulang.`
    return
  }

  if (!fileEntries.value.every((entry) => entry.status === 'uploaded')) {
    const failedCount = fileEntries.value.filter((entry) => entry.status === 'failed').length
    errorMsg.value = `${failedCount} berkas gagal diunggah ke object storage. Anda dapat mengulang berkas yang gagal tanpa mengunggah ulang berkas lain.`
    return
  }

  await finalizeDirectSession()
}

async function runUploadFlow() {
  const classification = classifySelectedSessionFiles(selectedFiles.value)
  if (classification.mode === 'invalid') {
    errorMsg.value = classification.error
    return
  }

  activeMode.value = classification.mode

  if (classification.mode === 'zip') {
    zipProgress.value = 15
    const formData = new FormData()
    formData.append('title', sessionTitle.value || 'New Mixing Session')
    for (const f of selectedFiles.value) {
      formData.append('files', f)
    }

    const res = await axios.post('/api/v1/sessions/upload-direct', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: (evt) => {
        if (evt?.total) {
          zipProgress.value = Math.min(95, Math.round((evt.loaded / evt.total) * 100))
        }
      }
    })

    zipProgress.value = 100
    emit('uploaded', res.data.session)
    return
  }

  if (!activeSessionId.value) {
    await initDirectSession()
  }

  const pendingEntries = fileEntries.value.filter((entry) => entry.status !== 'uploaded')
  if (pendingEntries.length === 0 && activeSessionId.value) {
    await finalizeDirectSession()
    return
  }

  await uploadEntriesAndFinalize(pendingEntries)
}

async function retrySingleFile(entry) {
  if (uploading.value) return
  errorMsg.value = ''
  uploading.value = true
  try {
    if (!activeSessionId.value || !entry.uploadUrl) {
      await runUploadFlow()
      return
    }
    const outcome = await uploadSingleEntry(entry)
    if (!outcome.ok) {
      errorMsg.value = outcome.expired
        ? `${outcome.message} Sesi baru akan dibuat untuk seluruh berkas saat Anda mengulang.`
        : outcome.message
      return
    }
    if (fileEntries.value.every((item) => item.status === 'uploaded')) {
      await finalizeDirectSession()
    }
  } catch (err) {
    errorMsg.value = err.response?.data?.error || err?.message || 'Gagal menyelesaikan unggahan sesi'
  } finally {
    uploading.value = false
  }
}

async function startUpload() {
  if (uploading.value) return
  const classification = classifySelectedSessionFiles(selectedFiles.value)
  if (classification.mode === 'invalid') {
    errorMsg.value = classification.error
    return
  }

  errorMsg.value = ''
  uploading.value = true
  try {
    await runUploadFlow()
  } catch (err) {
    errorMsg.value = err.response?.data?.error || err?.message || 'Gagal mengunggah berkas sesi ke object storage'
  } finally {
    uploading.value = false
  }
}

function formatEntryStatus(status) {
  if (status === 'uploading') return 'Mengunggah...'
  if (status === 'uploaded') return 'Selesai'
  if (status === 'failed') return 'Gagal'
  return 'Siap'
}
