<script setup>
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
</script>

<template>
  <div
    @click.self="closeModal"
    class="fixed inset-0 z-50 bg-[#111111]/55 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in"
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
      class="retro-glass-panel max-w-xl w-full p-6 sm:p-7 space-y-6 font-sans"
    >
      <!-- Modal Header -->
      <div class="flex items-start justify-between gap-4 border-b border-[#111111]/12 pb-4">
        <div>
          <span class="stamp-serrated inline-block px-3 py-0.5 text-[10px] bg-[#ffda40] text-[#111111] font-bold uppercase tracking-wider">
            Ingestion Studio
          </span>
          <h3 id="modal-title" class="text-xl sm:text-2xl font-editorial font-bold text-[#111111] mt-2 tracking-tight">
            Unggah Sesi Multitrack
          </h3>
          <p class="text-xs text-[#60605e] mt-0.5 font-normal">
            Mendukung berkas stem terpisah (WAV/FLAC/MP3/AIFF langsung ke R2) atau arsip .ZIP proyek DAW
          </p>
        </div>
        <button
          @click="closeModal"
          :disabled="uploading"
          type="button"
          aria-label="Tutup Dialog"
          class="btn-keycap btn-keycap-mini btn-keycap-white w-8 h-8 shrink-0"
        >
          <span aria-hidden="true" class="text-sm font-bold leading-none">✕</span>
        </button>
      </div>

      <div v-if="errorMsg" class="bg-rose-50/95 border border-rose-300 text-rose-900 text-xs p-3.5 rounded-[12px] font-medium">
        {{ errorMsg }}
      </div>

      <div class="space-y-4">
        <div>
          <label for="upload-session-title" class="block text-xs font-bold text-[#111111] mb-1.5">
            Judul Sesi / Nama Proyek
          </label>
          <input
            id="upload-session-title"
            v-model="sessionTitle"
            type="text"
            placeholder="Contoh: Echoes in the Night (Multitrack 24-bit)"
            class="w-full bg-white/90 border-[1.5px] border-[#111111]/20 rounded-[12px] px-4 py-3 text-sm text-[#111111] placeholder-[#60605e] focus:outline-none focus:border-[#111111] focus:bg-white transition-colors"
          />
        </div>

        <!-- Dropzone Area -->
        <div
          @dragover.prevent="isDragging = true"
          @dragleave.prevent="isDragging = false"
          @drop.prevent="handleDrop"
          :class="isDragging ? 'border-[#20afff] bg-[#20afff]/15' : 'border-[#111111]/25 bg-[#fcfcfb]/90 hover:border-[#111111]/45'"
          class="border-2 border-dashed rounded-[16px] p-8 text-center cursor-pointer transition-all relative group"
        >
          <input
            type="file"
            multiple
            accept=".wav,.flac,.zip,.mp3,.aiff"
            :disabled="uploading"
            @change="handleFileSelect"
            class="absolute inset-0 opacity-0 cursor-pointer"
          />

          <div class="w-12 h-12 rounded-[14px] bg-[#18181b] text-white border-2 border-[#111111] shadow-[2px_3px_0_#111111] flex items-center justify-center mx-auto mb-3 group-hover:-translate-y-0.5 transition-transform">
            <svg class="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 100-6 3 3 0 000 6z" />
            </svg>
          </div>

          <p class="text-sm font-semibold text-[#111111]">
            Tarik &amp; jatuhkan stem ke sini, atau <span class="underline decoration-[#20afff] decoration-2 underline-offset-4">pilih berkas</span>
          </p>
          <p class="text-xs text-[#60605e] mt-1 font-normal">
            Maksimal <span class="font-telemetry font-semibold text-[#111111]">500 MB</span> per sesi (<span class="font-telemetry font-semibold text-[#111111]">250 MB</span> per berkas) &middot; Presisi <span class="font-telemetry font-semibold text-[#111111]">24/32-bit</span> float terjaga
          </p>
        </div>

        <!-- File selection summary -->
        <div v-if="fileEntries.length" class="space-y-1.5 max-h-40 overflow-y-auto pr-1">
          <span class="text-xs font-bold text-[#111111] block tabular-nums">
            {{ fileEntries.length }} Berkas Siap Diunggah:
          </span>
          <div
            v-for="entry in fileEntries"
            :key="entry.key"
            class="retro-telemetry-plate flex items-center justify-between gap-2 px-3.5 py-2 text-xs text-[#111111]"
          >
            <div class="min-w-0 flex-1">
              <p class="truncate font-medium">{{ entry.name }}</p>
              <p v-if="entry.error" class="text-[11px] text-rose-700 truncate">{{ entry.error }}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="text-[#60605e] font-telemetry text-[11px]">{{ (entry.size / (1024 * 1024)).toFixed(2) }} MB</span>
              <span
                class="text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full border"
                :class="{
                  'bg-emerald-50 text-emerald-800 border-emerald-300': entry.status === 'uploaded',
                  'bg-rose-50 text-rose-800 border-rose-300': entry.status === 'failed',
                  'bg-sky-50 text-sky-800 border-sky-300': entry.status === 'uploading',
                  'bg-[#f1f0eb] text-[#60605e] border-[#c1c0bc]': entry.status === 'queued',
                }"
              >
                {{ formatEntryStatus(entry.status) }}
              </span>
              <button
                v-if="entry.status === 'failed'"
                type="button"
                :disabled="uploading"
                @click="retrySingleFile(entry)"
                class="text-[11px] font-bold underline text-[#111111] hover:text-[#20afff] cursor-pointer"
              >
                Ulangi
              </button>
            </div>
          </div>
        </div>

        <!-- Ingestion Progress bar -->
        <div v-if="uploading || hasFailedEntries" class="retro-telemetry-plate p-3 space-y-2">
          <div class="flex justify-between text-xs text-[#111111] font-medium">
            <span>
              {{ finalizing ? 'Memverifikasi audio di penyimpanan...' : 'Mengunggah ke penyimpanan studio...' }}
            </span>
            <span class="font-telemetry font-bold">{{ uploadProgress }}%</span>
          </div>
          <div class="w-full h-2.5 bg-[#eaeef4] border border-[#111111]/20 rounded-full overflow-hidden">
            <div class="h-full bg-[#20afff] transition-all duration-300 rounded-full" :style="{ width: uploadProgress + '%' }"></div>
          </div>
        </div>
      </div>

      <!-- Action buttons -->
      <div class="flex justify-end gap-3 pt-3 border-t border-[#111111]/12">
        <button
          type="button"
          @click="closeModal"
          :disabled="uploading"
          class="btn-keycap btn-keycap-sm btn-keycap-white px-5 py-2.5 text-xs"
        >
          Batal
        </button>
        <button
          data-testid="upload-submit-btn"
          type="button"
          @click="startUpload"
          :disabled="uploading || !selectedFiles.length"
          class="btn-keycap btn-keycap-sm btn-keycap-blue px-6 py-2.5 text-xs"
        >
          <template v-if="uploading">
            {{ finalizing ? 'Memfinalisasi Sesi...' : 'Mengunggah & Memproses...' }}
          </template>
          <template v-else-if="hasFailedEntries">
            Ulangi Berkas Gagal
          </template>
          <template v-else-if="allEntriesUploaded && activeSessionId">
            Selesaikan Unggahan
          </template>
          <template v-else>
            Mulai Transmisi Audio
          </template>
        </button>
      </div>
    </div>
  </div>
</template>
