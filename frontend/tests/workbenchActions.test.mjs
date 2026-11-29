import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import { useAuthStore } from '../src/stores/auth.js'
import { useWorkbenchStore } from '../src/stores/workbench.js'

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), defaults: { headers: { common: {} } } },
}))

describe('workbench store actions', () => {
  let store
  let auth

  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    store = useWorkbenchStore()
    auth = useAuthStore()
    axios.get.mockReset()
    axios.post.mockReset()
    axios.get.mockResolvedValue({ data: { jobId: 'job-1', status: 'PROCESSING', progress: 1 } })
  })

  afterEach(() => {
    store.reset()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('rejects separation without a file and keeps the validation message', async () => {
    await expect(store.startSeparation()).rejects.toThrow('Berkas audio wajib dipilih')

    expect(store.error).toContain('Berkas audio wajib dipilih')
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('starts a separation job, updates wallet, and schedules polling', async () => {
    const file = new File(['audio'], 'mix.wav', { type: 'audio/wav' })
    axios.post.mockResolvedValue({
      data: { jobId: 'job-1', fileName: 'server.wav', walletBalance: 17 },
    })

    const result = await store.startSeparation(file)
    await vi.advanceTimersByTimeAsync(0)

    expect(result.jobId).toBe('job-1')
    expect(axios.post).toHaveBeenCalledWith('/api/v1/workbench/separate', expect.any(FormData))
    expect(store.job).toMatchObject({ jobId: 'job-1', fileName: 'server.wav', status: 'PROCESSING', progress: 1 })
    expect(auth.walletBalance).toBe(17)
    expect(store.isUploading).toBe(false)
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
  })

  it('validates splitter source and non-empty regions before posting', async () => {
    await expect(store.executeSplit({ regions: [{ name: 'part', startSec: 0, endSec: 1 }] }))
      .rejects.toThrow('Pilih stem atau unggah berkas audio')

    store.loadLocalFileInSplitter(new File(['audio'], 'mix.wav'))
    await expect(store.executeSplit({ regions: [] })).rejects.toThrow('Tambahkan minimal 1 segmen')

    expect(axios.post).not.toHaveBeenCalled()
    expect(store.isSplitting).toBe(false)
  })

  it('normalizes regions and exports a local file split', async () => {
    const file = new File(['audio'], 'mix.wav')
    store.loadLocalFileInSplitter(file, 12)
    axios.post.mockResolvedValue({
      data: { splitId: 'split-1', walletBalance: 8, assets: [{ name: 'verse' }] },
    })

    const result = await store.executeSplit({
      regions: [{ name: 'verse', startSec: '1.25', endSec: '4.5' }, { startSec: 5, endSec: 6 }],
    })

    const form = axios.post.mock.calls[0][1]
    expect(axios.post.mock.calls[0][0]).toBe('/api/v1/workbench/split')
    expect(form.get('audio')).toBeInstanceOf(File)
    expect(JSON.parse(form.get('regions'))).toEqual([
      { name: 'verse', startSec: 1.25, endSec: 4.5 },
      { name: '', startSec: 5, endSec: 6 },
    ])
    expect(form.get('fadeMs')).toBe('15')
    expect(result).toMatchObject({ splitId: 'split-1', sourceFileName: 'mix.wav', totalAssets: 1, fadeMs: 15 })
    expect(auth.walletBalance).toBe(8)
    expect(store.isSplitting).toBe(false)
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

    store.openStemInSplitter({ name: 'drums', audioUrl: 'https://example.test/drums.wav', durationSec: '20' })
    expect(store.splitterSource).toMatchObject({ file: null, stemName: 'drums', jobId: null, rawDurationSec: 20 })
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
