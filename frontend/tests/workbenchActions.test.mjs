import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import { useAuthStore } from '../src/stores/auth.js'
import { useWorkbenchStore } from '../src/stores/workbench.js'
import { uploadFileToPresignedUrl } from '../src/utils/presignedUpload.js'

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), defaults: { headers: { common: {} } } },
}))

vi.mock('../src/utils/presignedUpload.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    uploadFileToPresignedUrl: vi.fn(async ({ onProgress }) => {
      onProgress?.({ loaded: 50, total: 100 })
      return { status: 200, etag: '"mock-etag"' }
    }),
  }
})

describe('workbench store actions', () => {
  let store
  let auth

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    setActivePinia(createPinia())
    store = useWorkbenchStore()
    auth = useAuthStore()
    axios.get.mockReset()
    axios.post.mockReset()
    uploadFileToPresignedUrl.mockClear()
    axios.get.mockResolvedValue({ data: { jobId: 'job-1', status: 'PROCESSING', progress: 1 } })
  })

  afterEach(() => {
    store.reset()
    auth.logout()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('rejects separation without a file and keeps the validation message', async () => {
    await expect(store.startSeparation()).rejects.toThrow('Berkas audio wajib dipilih')

    expect(store.error).toContain('Berkas audio wajib dipilih')
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('starts a separation job via direct-to-R2 upload-init, updates wallet, and schedules polling', async () => {
    const file = new File(['audio'], 'mix.wav', { type: 'audio/wav' })
    axios.post
      .mockResolvedValueOnce({
        data: {
          uploadId: 'up-1',
          storageKey: 'workbench/u1/staging/up-1-mix.wav',
          uploadUrl: 'https://r2.example.test/put',
          contentType: 'audio/wav',
        },
      })
      .mockResolvedValueOnce({
        data: { jobId: 'job-1', fileName: 'server.wav', walletBalance: 17 },
      })

    const result = await store.startSeparation(file)
    await vi.advanceTimersByTimeAsync(0)

    expect(result.jobId).toBe('job-1')
    expect(axios.post).toHaveBeenNthCalledWith(1, '/api/v1/workbench/upload-init', {
      fileName: 'mix.wav',
      size: file.size,
      contentType: 'audio/wav',
    })
    expect(uploadFileToPresignedUrl).toHaveBeenCalledOnce()
    expect(axios.post).toHaveBeenNthCalledWith(2, '/api/v1/workbench/separate', {
      sourceStorageKey: 'workbench/u1/staging/up-1-mix.wav',
      fileName: 'mix.wav',
    })
    expect(store.job).toMatchObject({ jobId: 'job-1', fileName: 'server.wav', status: 'PROCESSING', progress: 1 })
    expect(auth.walletBalance).toBe(17)
    expect(store.isUploading).toBe(false)
    expect(store.uploadProgress).toBe(0)
    expect(store.polling).toBe(true)
  })

  it('records separation API errors and always clears the uploading state', async () => {
    const file = new File(['audio'], 'mix.wav')
    const failure = { response: { status: 413, data: { error: 'File too large' } } }
    axios.post.mockRejectedValue(failure)

    await expect(store.startSeparation(file)).rejects.toBe(failure)

    expect(store.error).toBe('File too large')
    expect(store.errorStatus).toBe(413)
    expect(store.isUploading).toBe(false)
    expect(store.uploadProgress).toBe(0)
  })

  it('polls a running job after a new store is created for the same account', async () => {
    auth.setAuth({ id: 'engineer-1' }, 'test-token', 12)
    axios.post
      .mockResolvedValueOnce({ data: { storageKey: 'workbench/engineer-1/staging/mix.wav', uploadUrl: 'https://r2.example.test/put' } })
      .mockResolvedValueOnce({ data: { jobId: 'job-1', status: 'QUEUED', fileName: 'mix.wav', walletBalance: 7 } })
    await store.startSeparation(new File(['audio'], 'mix.wav'))
    await vi.advanceTimersByTimeAsync(0)
    store.stopPolling()

    setActivePinia(createPinia())
    store = useWorkbenchStore()
    auth = useAuthStore()
    axios.get
      .mockResolvedValueOnce({ data: { jobId: 'job-1', status: 'PROCESSING', progress: 50 } })
      .mockResolvedValueOnce({ data: { jobId: 'job-1', status: 'COMPLETED', progress: 100, stems: [{ name: 'vocals' }] } })
    store.restoreSeparationJob()
    await vi.advanceTimersByTimeAsync(0)

    expect(store.job).toMatchObject({ jobId: 'job-1', status: 'PROCESSING', progress: 50 })
    expect(store.polling).toBe(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(store.hasCompletedJob).toBe(true)
    expect(store.polling).toBe(false)
    expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/separate'))).toHaveLength(1)
    expect(auth.walletBalance).toBe(7)
  })

  it('keeps recovered jobs scoped to their owner and forgets expired jobs', async () => {
    auth.setAuth({ id: 'engineer-1' }, 'test-token', 12)
    axios.post
      .mockResolvedValueOnce({ data: { storageKey: 'workbench/engineer-1/staging/mix.wav', uploadUrl: 'https://r2.example.test/put' } })
      .mockResolvedValueOnce({ data: { jobId: 'job-1', status: 'QUEUED', fileName: 'mix.wav', walletBalance: 7 } })
    await store.startSeparation(new File(['audio'], 'mix.wav'))
    await vi.advanceTimersByTimeAsync(0)
    axios.get.mockClear()

    auth.setAuth({ id: 'engineer-2' }, 'another-token', 12)
    store.restoreSeparationJob()
    expect(store.job).toBeNull()
    expect(axios.get).not.toHaveBeenCalled()

    auth.setAuth({ id: 'engineer-1' }, 'test-token', 7)
    axios.get.mockRejectedValueOnce({ response: { status: 404, data: { error: 'Pekerjaan workbench tidak ditemukan' } } })
    store.restoreSeparationJob()
    await vi.advanceTimersByTimeAsync(0)
    expect(axios.get).toHaveBeenCalledWith('/api/v1/workbench/jobs/job-1')
    expect(store.job).toBeNull()
    expect(store.error).toBe('Pekerjaan workbench tidak ditemukan')

    store.restoreSeparationJob()
    await vi.advanceTimersByTimeAsync(1500)
    expect(axios.get).toHaveBeenCalledTimes(1)
  })

  it('keeps progress and wallet stable when upload progress has no total and the server omits metadata', async () => {
    const file = new File(['audio'], 'mix.wav')
    const pollJob = vi.spyOn(store, 'pollJob').mockImplementation(() => {})
    auth.updateBalance(12)
    axios.post
      .mockResolvedValueOnce({ data: { storageKey: 'staged', uploadUrl: 'https://r2.example.test/put' } })
      .mockResolvedValueOnce({ data: { jobId: 'job-1', status: 'PROCESSING', walletBalance: null } })
    uploadFileToPresignedUrl.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ loaded: 3, total: 0 })
      expect(store.uploadProgress).toBe(0)
      onProgress({ loaded: 5, total: 5 })
      expect(store.uploadProgress).toBe(99)
    })

    await store.startSeparation(file)

    expect(store.job).toMatchObject({ jobId: 'job-1', fileName: 'mix.wav', status: 'PROCESSING' })
    expect(auth.walletBalance).toBe(12)
    expect(pollJob).toHaveBeenCalledExactlyOnceWith('job-1')
    expect(store.uploadProgress).toBe(0)
  })

  it.each([
    ['separation', 'startSeparation', 'Gagal memulai pemisahan stem audio'],
    ['split', 'executeSplit', 'Gagal memecah segmen audio'],
    ['Studio handoff', 'sendToStudio', 'Gagal mengirim stem ke Studio Workspace'],
  ])('shows a fallback when the %s request has no error details', async (_, action, message) => {
    const file = new File(['audio'], 'mix.wav')
    store.job = { jobId: 'job-1' }
    store.openStemInSplitter({ name: 'vocals' })
    const failure = {}
    axios.post.mockRejectedValue(failure)

    const args = { startSeparation: [file], executeSplit: [{ regions: [{ startSec: 0, endSec: 1 }] }], sendToStudio: [] }
    await expect(store[action](...args[action])).rejects.toBe(failure)

    expect(store.error).toBe(message)
    expect(store.errorStatus).toBeNull()
    expect(store.isUploading).toBe(false)
    expect(store.isSplitting).toBe(false)
    expect(store.isSendingToStudio).toBe(false)
  })

  it('validates splitter source and non-empty regions before posting', async () => {
    await expect(store.executeSplit({ regions: [{ name: 'part', startSec: 0, endSec: 1 }] }))
      .rejects.toThrow('Pilih stem atau unggah berkas audio')

    store.loadLocalFileInSplitter(new File(['audio'], 'mix.wav'))
    await expect(store.executeSplit({ regions: [] })).rejects.toThrow('Tambahkan minimal 1 segmen')

    expect(axios.post).not.toHaveBeenCalled()
    expect(store.isSplitting).toBe(false)
  })

  it('normalizes regions and exports a local file split via direct-to-R2 staging', async () => {
    const file = new File(['audio'], 'mix.wav', { type: 'audio/wav' })
    store.loadLocalFileInSplitter(file, 12)
    axios.post
      .mockResolvedValueOnce({
        data: {
          uploadId: 'up-2',
          storageKey: 'workbench/u1/staging/up-2-mix.wav',
          uploadUrl: 'https://r2.example.test/split-put',
          contentType: 'audio/wav',
        },
      })
      .mockResolvedValueOnce({
        data: { splitId: 'split-1', walletBalance: 8, assets: [{ name: 'verse' }] },
      })

    const result = await store.executeSplit({
      regions: [{ name: 'verse', startSec: '1.25', endSec: '4.5' }, { startSec: 5, endSec: 6 }],
    })

    expect(axios.post).toHaveBeenNthCalledWith(1, '/api/v1/workbench/upload-init', {
      fileName: 'mix.wav',
      size: file.size,
      contentType: 'audio/wav',
    })
    expect(uploadFileToPresignedUrl).toHaveBeenCalledOnce()
    expect(axios.post).toHaveBeenNthCalledWith(2, '/api/v1/workbench/split', {
      sourceStorageKey: 'workbench/u1/staging/up-2-mix.wav',
      fileName: 'mix.wav',
      regions: [
        { name: 'verse', startSec: 1.25, endSec: 4.5 },
        { name: '', startSec: 5, endSec: 6 },
      ],
      fadeMs: 15,
    })
    expect(result).toMatchObject({ splitId: 'split-1', sourceFileName: 'mix.wav', totalAssets: 1, fadeMs: 15 })
    expect(auth.walletBalance).toBe(8)
    expect(store.isSplitting).toBe(false)
    expect(store.uploadProgress).toBe(0)
  })

  it('submits a workbench stem split and uses the source format fallback', async () => {
    store.job = { jobId: 'job-2', sourceFormat: { targetFormat: 'flac' } }
    store.openStemInSplitter({ name: 'vocals', label: 'Vocal', durationSec: '32' })
    axios.post.mockResolvedValue({ data: { splitId: 'split-2', assets: [] } })

    const result = await store.executeSplit({ regions: [{ name: 'intro', startSec: 0, endSec: 3 }], fadeMs: 25 })

    expect(axios.post).toHaveBeenCalledWith('/api/v1/workbench/split', {
      jobId: 'job-2',
      stemName: 'vocals',
      regions: [{ name: 'intro', startSec: 0, endSec: 3 }],
      fadeMs: 25,
    })
    expect(result.sourceFileName).toBe('Vocal (vocals.wav)')
    expect(result.sourceFormat).toEqual({ targetFormat: 'flac' })
    expect(result.totalAssets).toBe(0)
  })

  it('keeps split progress stable without total bytes and defaults missing result metadata', async () => {
    const file = new File(['audio'], 'mix.wav')
    store.loadLocalFileInSplitter(file)
    axios.post
      .mockResolvedValueOnce({ data: { storageKey: 'staging/mix.wav', uploadUrl: 'https://r2.example.test/put' } })
      .mockResolvedValueOnce({ data: { splitId: 'split-1' } })
    uploadFileToPresignedUrl.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ loaded: 3, total: 0 })
      expect(store.uploadProgress).toBe(0)
    })

    await expect(store.executeSplit({ regions: [{ startSec: 0, endSec: 1 }] })).resolves.toMatchObject({
      splitId: 'split-1',
      sourceFileName: 'mix.wav',
      totalAssets: 0,
      assets: [],
    })
    expect(store.uploadProgress).toBe(0)
  })

  it('records split API errors and resets the splitting flag', async () => {
    store.loadLocalFileInSplitter(new File(['audio'], 'mix.wav'))
    const failure = { response: { status: 422, data: { error: 'Invalid region' } } }
    axios.post.mockRejectedValue(failure)

    await expect(store.executeSplit({ regions: [{ startSec: 2, endSec: 1 }] })).rejects.toBe(failure)

    expect(store.error).toBe('Invalid region')
    expect(store.errorStatus).toBe(422)
    expect(store.isSplitting).toBe(false)
  })

  it('validates missing download targets', async () => {
    await expect(store.downloadZip()).rejects.toThrow('Tidak ada pekerjaan workbench')
    await expect(store.downloadStem('vocals')).rejects.toThrow('Stem tidak tersedia')
    await expect(store.downloadSplitZip()).rejects.toThrow('Hasil pemecahan aset')
    await expect(store.downloadSplitAsset({ name: 'verse' })).rejects.toThrow('Berkas aset audio belum tersedia')

    expect(axios.get).not.toHaveBeenCalled()
  })

  it('downloads a stem using encoded identifiers and the response filename', async () => {
    store.job = { jobId: 'job/1', fileName: 'mix.wav' }
    axios.get.mockResolvedValue({
      data: new Blob(['zip']),
      headers: { 'content-disposition': "attachment; filename*=UTF-8''vocal%20stem.wav" },
    })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await expect(store.downloadStem('lead vocal', 'flac24')).resolves.toBe('vocal stem.wav')

    expect(axios.get).toHaveBeenCalledWith(
      '/api/v1/workbench/jobs/job/1/stems/lead%20vocal/download?format=flac24',
      { responseType: 'blob' },
    )
    expect(URL.createObjectURL).toHaveBeenCalled()
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
    expect(store.error).toBeNull()
  })

  it('extracts a server error from a blob download failure and clears the busy flag', async () => {
    store.job = { jobId: 'job-1', fileName: 'mix.wav' }
    const failure = { response: { data: new Blob([JSON.stringify({ error: 'Export unavailable' })]) } }
    axios.get.mockRejectedValue(failure)

    await expect(store.downloadZip()).rejects.toBe(failure)

    expect(store.error).toBe('Export unavailable')
    expect(store.isDownloadingZip).toBe(false)
  })

  it.each([
    [new Blob(['{}']), 'Gagal mengunduh berkas stem audio'],
    [new Blob(['unparseable']), 'Gagal mengunduh berkas stem audio'],
    [{ error: 'Stem expired' }, 'Stem expired'],
  ])('reports stem download errors when the response body is %s', async (data, message) => {
    store.job = { jobId: 'job-1' }
    const failure = { response: { data } }
    axios.get.mockRejectedValue(failure)

    await expect(store.downloadStem('vocals')).rejects.toBe(failure)

    expect(store.error).toBe(message)
  })

  it.each([
    ["attachment; filename*=UTF-8'' broken%GG.wav ", 'broken%GG.wav'],
    ['attachment', 'Polaris_Workbench_Stems.zip'],
    [42, 'Polaris_Workbench_Stems.zip'],
  ])('downloads with a safe filename from content disposition %s', async (disposition, filename) => {
    store.job = { jobId: 'job-zip' }
    axios.get.mockResolvedValue({ data: new Blob(['zip']), headers: { 'content-disposition': disposition } })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download')
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const clickedFileNames = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      clickedFileNames.push(this.download)
    })

    await expect(store.downloadZip('job-zip', '')).resolves.toBe(filename)
    expect(axios.get).toHaveBeenLastCalledWith(
      '/api/v1/workbench/jobs/job-zip/download-zip?format=auto',
      { responseType: 'blob' },
    )
    expect(clickedFileNames).toEqual([filename])
    expect(store.isDownloadingZip).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:download')
  })

  it('rejects a Studio handoff without an active job', async () => {
    await expect(store.sendToStudio()).rejects.toThrow('Tidak ada pekerjaan pemisahan stem yang aktif')
    expect(axios.post).not.toHaveBeenCalled()
    expect(store.isSendingToStudio).toBe(false)
  })

  it('includes source-format hints when exporting a split asset', async () => {
    store.splitResult = {
      sourceFormat: { targetFormat: 'mp3', bitrateKbps: 320 },
    }
    axios.get.mockResolvedValue({ data: new Blob(['wav']), headers: {} })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:asset')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await store.downloadSplitAsset({ storageKey: 'sessions/a b.wav', name: 'verse' }, 'wav24')

    const url = axios.get.mock.calls[0][0]
    const query = new URL(url, 'http://localhost').searchParams
    expect(query.get('storageKey')).toBe('sessions/a b.wav')
    expect(query.get('format')).toBe('wav24')
    expect(query.get('fileName')).toBe('verse.wav')
    expect(query.get('sourceTargetFormat')).toBe('mp3')
    expect(query.get('sourceBitrateKbps')).toBe('320')
  })

  it('falls back to generic download names and the original format when export metadata is missing', async () => {
    store.job = { jobId: 'job-1' }
    store.splitResult = { splitId: 'split-1' }
    axios.get.mockResolvedValue({ data: new Blob(['audio']), headers: {} })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download')
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await expect(store.downloadStem('vocals', '')).resolves.toBe('vocals.wav')
    await expect(store.downloadSplitZip('')).resolves.toBe('Polaris_Workbench_Assets.zip')
    await expect(store.downloadSplitAsset({ storageKey: 'staging/clip' }, '')).resolves.toBe('asset.wav')

    expect(axios.get.mock.calls).toEqual([
      ['/api/v1/workbench/jobs/job-1/stems/vocals/download?format=auto', { responseType: 'blob' }],
      ['/api/v1/workbench/splits/split-1/download-zip?format=auto', { responseType: 'blob' }],
      ['/api/v1/workbench/export?storageKey=staging%2Fclip&format=auto&fileName=asset.wav', { responseType: 'blob' }],
    ])
    expect(store.isDownloadingZip).toBe(false)
  })

  it('sends only non-empty Studio options and resets its busy state', async () => {
    store.job = { jobId: 'job-3' }
    axios.post.mockResolvedValue({ data: { sessionId: 'session-3' } })

    await expect(store.sendToStudio('  Album  ', ['vocals', 'bass']))
      .resolves.toEqual({ sessionId: 'session-3' })

    expect(axios.post).toHaveBeenCalledWith('/api/v1/workbench/jobs/job-3/send-to-session', {
      title: 'Album', stemNames: ['vocals', 'bass'],
    })
    expect(store.isSendingToStudio).toBe(false)

    axios.post.mockResolvedValueOnce({ data: {} })
    await store.sendToStudio('   ', [])
    expect(axios.post).toHaveBeenLastCalledWith('/api/v1/workbench/jobs/job-3/send-to-session', {})
  })

  it('records Studio API errors and resets its busy state', async () => {
    store.job = { jobId: 'job-4' }
    const failure = { response: { data: { error: 'Session creation rejected' } } }
    axios.post.mockRejectedValue(failure)

    await expect(store.sendToStudio('Album', ['vocals'])).rejects.toBe(failure)

    expect(store.error).toBe('Session creation rejected')
    expect(store.isSendingToStudio).toBe(false)
  })

  it('switches splitter sources, revokes old blob URLs, and validates duration updates', () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const file = new File(['audio'], 'local.wav')
    store.splitterSource.rawUrl = 'blob:old'

    store.loadLocalFileInSplitter(file, '10.5')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:old')
    expect(store.splitterSource).toMatchObject({ file, fileName: 'local.wav', rawUrl: 'blob:local', rawDurationSec: 10.5 })
    store.setSplitterDuration(0)
    expect(store.splitterSource.rawDurationSec).toBe(10.5)
    store.setSplitterDuration('15')
    expect(store.splitterSource.rawDurationSec).toBe(15)

    store.openStemInSplitter({
      name: 'drums',
      audioUrl: 'https://example.test/drums.flac',
      previewAudioUrl: 'https://example.test/drums-preview.mp3',
      durationSec: '20',
    })
    expect(store.splitterSource).toMatchObject({
      file: null,
      stemName: 'drums',
      jobId: null,
      rawUrl: 'https://example.test/drums-preview.mp3',
      rawDurationSec: 20,
    })
    expect(store.activeTab).toBe('splitter')
  })

  it('resets state, revokes the splitter blob URL, and cancels polling', () => {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    store.splitterSource.rawUrl = 'blob:reset'
    store.job = { jobId: 'job-reset', status: 'PROCESSING' }
    store.polling = true
    store.isSendingToStudio = true

    store.reset()

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:reset')
    expect(store.job).toBeNull()
    expect(store.polling).toBe(false)
    expect(store.splitterSource.rawUrl).toBeNull()
    expect(store.isSendingToStudio).toBe(false)
    expect(store.activeTab).toBe('separator')
  })
})
