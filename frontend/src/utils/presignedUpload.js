export const MAX_UPLOAD_FILES = 50
export const MAX_SINGLE_FILE_BYTES = 250 * 1024 * 1024
export const MAX_TOTAL_UPLOAD_BYTES = 500 * 1024 * 1024

const AUDIO_EXTENSIONS = ['.wav', '.flac', '.mp3', '.aiff']
const AUDIO_MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.aiff': 'audio/aiff',
}

function getExtension(name = '') {
  const str = String(name)
  const idx = str.lastIndexOf('.')
  // Match Node path.extname semantics so dotfiles like ".wav" have empty extension
  return idx > 0 ? str.slice(idx).toLowerCase() : ''
}

export function inferAudioContentType(file) {
  const declared = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : ''
  if (declared && declared.startsWith('audio/')) {
    return declared
  }
  const ext = getExtension(file?.name)
  return AUDIO_MIME_BY_EXT[ext] || 'audio/wav'
}

export function classifySelectedSessionFiles(files) {
  const list = Array.from(files || [])
  if (list.length === 0) {
    return { mode: 'invalid', error: 'Pilih minimal satu berkas audio (WAV/FLAC/MP3/AIFF) atau arsip ZIP' }
  }
  if (list.length > MAX_UPLOAD_FILES) {
    return { mode: 'invalid', error: 'Maksimal 50 berkas audio per sesi' }
  }

  let hasZip = false
  let hasAudio = false
  let totalBytes = 0

  for (const file of list) {
    const ext = getExtension(file?.name)
    if (ext === '.zip') {
      hasZip = true
    } else if (AUDIO_EXTENSIONS.includes(ext)) {
      hasAudio = true
    } else {
      return { mode: 'invalid', error: `Format berkas "${file?.name || 'unknown'}" tidak didukung. Gunakan WAV, FLAC, MP3, AIFF, atau ZIP.` }
    }

    if (file.size <= 0) {
      return { mode: 'invalid', error: `Berkas "${file.name}" kosong atau rusak` }
    }
    if (file.size > MAX_SINGLE_FILE_BYTES) {
      return { mode: 'invalid', error: `Ukuran "${file.name}" melebihi batas maksimal 250 MB per berkas` }
    }
    totalBytes += file.size
    if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
      return { mode: 'invalid', error: 'Total ukuran unggahan melebihi batas maksimal 500 MB per sesi' }
    }
  }

  if (hasZip && hasAudio) {
    return { mode: 'invalid', error: 'Jangan campurkan arsip .ZIP dengan berkas audio satuan dalam satu unggahan' }
  }
  if (hasZip && list.length > 1) {
    return { mode: 'invalid', error: 'Unggah satu arsip .ZIP per sesi' }
  }

  return { mode: hasZip ? 'zip' : 'direct-r2' }
}

/**
 * Uploads a single File directly to a presigned S3/R2 PUT URL without Axios global Authorization headers.
 */
export function uploadFileToPresignedUrl({
  file,
  uploadUrl,
  contentType,
  onProgress,
  createXhr = () => new XMLHttpRequest(),
} = {}) {
  return new Promise((resolve, reject) => {
    const xhr = createXhr()
    const resolvedType = contentType || inferAudioContentType(file)

    xhr.open('PUT', uploadUrl, true)
    xhr.setRequestHeader('Content-Type', resolvedType)

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (!onProgress) return
        const total = event?.lengthComputable && event.total ? event.total : (file?.size || 0)
        const loaded = event?.loaded ?? 0
        onProgress({ loaded: Math.min(loaded, total), total })
      }
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({
          status: xhr.status,
          etag: typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader('ETag') : null,
        })
        return
      }

      if (xhr.status === 403) {
        const err = new Error(`Tautan unggahan "${file?.name || 'berkas'}" kedaluwarsa (403). Muat ulang unggahan.`)
        err.statusCode = 403
        err.isExpired = true
        reject(err)
        return
      }

      const err = new Error(`Gagal mengunggah "${file?.name || 'berkas'}" ke object storage (HTTP ${xhr.status})`)
      err.statusCode = xhr.status
      reject(err)
    }

    xhr.onerror = () => {
      const err = new Error(`Koneksi atau konfigurasi CORS R2 gagal saat mengunggah "${file?.name || 'berkas'}"`)
      err.statusCode = 0
      err.isNetworkError = true
      reject(err)
    }

    xhr.onabort = () => {
      const err = new Error(`Unggahan "${file?.name || 'berkas'}" dibatalkan`)
      err.statusCode = 0
      err.isAborted = true
      reject(err)
    }

    xhr.send(file)
  })
}
