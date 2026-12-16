import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
import { useAuthStore } from '../src/stores/auth.js'
import { useWorkbenchStore } from '../src/stores/workbench.js'

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

describe('workbench polling lifecycle', () => {
  let store

  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    store = useWorkbenchStore()
    axios.get.mockReset()
    axios.post.mockReset()
  })

  afterEach(() => {
    store.reset()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('clears the polling timer when a job reaches COMPLETED', async () => {
    const jobId = 'job-terminal'
    store.job = { jobId, fileName: 'song.wav', status: 'QUEUED', stems: [] }
    axios.get
      .mockResolvedValueOnce({ data: { jobId, status: 'PROCESSING', progress: 35, stems: [] } })
      .mockResolvedValueOnce({ data: { jobId, status: 'COMPLETED', progress: 100, stems: [{ name: 'vocals' }] } })

    store.pollJob(jobId)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.job.status).toBe('PROCESSING')
    expect(store.polling).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1500)

    expect(store.job.status).toBe('COMPLETED')
    expect(store.hasCompletedJob).toBe(true)
    expect(store.polling).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops polling and records an authorization error on a 404 response', async () => {
    const jobId = 'job-missing'
    store.job = { jobId, status: 'PROCESSING', stems: [] }
    axios.get.mockRejectedValue({ response: { status: 404, data: { error: 'Job not found' } } })

    store.pollJob(jobId)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.polling).toBe(false)
    expect(store.error).toBe('Job not found')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([401, 403])('terminates polling immediately on HTTP %i', async (status) => {
    store.job = { jobId: `job-${status}`, status: 'PROCESSING', stems: [] }
    axios.get.mockRejectedValue({ response: { status, data: { error: `denied-${status}` } } })

    store.pollJob(`job-${status}`)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.polling).toBe(false)
    expect(store.error).toBe(`denied-${status}`)
    expect(axios.get).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops after exactly five consecutive polling errors', async () => {
    store.job = { jobId: 'job-error-threshold', status: 'PROCESSING', stems: [] }
    axios.get.mockRejectedValue({ response: { status: 503, data: { error: 'upstream unavailable' } } })

    store.pollJob('job-error-threshold')
    await vi.advanceTimersByTimeAsync(0)
    expect(axios.get).toHaveBeenCalledTimes(1)
    expect(store.polling).toBe(true)

    for (let errorCount = 2; errorCount <= 5; errorCount++) {
      await vi.advanceTimersByTimeAsync(1500)
      expect(axios.get).toHaveBeenCalledTimes(errorCount)
      expect(store.polling).toBe(errorCount < 5)
    }

    expect(store.error).toBe('upstream unavailable')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['Decode failed', true, 'Decode failed (Token telah dikembalikan otomatis)'],
    ['Decode failed', false, 'Decode failed'],
    [undefined, false, null],
  ])('stops on a failed job and reconciles the wallet (error %s, refund %s)', async (error, tokenRefunded, message) => {
    const jobId = 'job-failed'
    store.job = { jobId, status: 'PROCESSING' }
    const refreshWallet = vi.spyOn(useAuthStore(), 'fetchMe').mockResolvedValue(undefined)
    axios.get.mockResolvedValue({ data: { jobId, status: 'FAILED', error, tokenRefunded } })

    store.pollJob(jobId)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.job).toMatchObject({ status: 'FAILED', fileName: '', progress: 0, error: error ?? null })
    expect(store.error).toBe(message)
    expect(store.polling).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(refreshWallet).toHaveBeenCalledOnce()
  })

  it.each(['resolve', 'reject'])('deduplicates polls and ignores an old response after reset (%s)', async (outcome) => {
    const jobId = 'old-job'
    store.job = { jobId, status: 'QUEUED' }
    let settleOldRequest
    axios.get.mockImplementationOnce(() => new Promise((resolve, reject) => {
      settleOldRequest = outcome === 'resolve'
        ? () => resolve({ data: { jobId, status: 'COMPLETED', stems: [{ name: 'vocals' }] } })
        : () => reject({ response: { status: 404, data: { error: 'Old job missing' } } })
    }))

    const pending = store.fetchJobStatus(jobId)
    await expect(store.fetchJobStatus(jobId)).resolves.toBeNull()
    expect(axios.get).toHaveBeenCalledOnce()

    store.reset()
    store.job = { jobId: 'new-job', status: 'QUEUED' }
    settleOldRequest()
    await expect(pending).resolves.toBeNull()
    expect(store.job).toEqual({ jobId: 'new-job', status: 'QUEUED' })
    expect(store.error).toBeNull()
  })

  it('requires a job identifier and handles a terminal HTTP response without an error body', async () => {
    store.pollJob()
    await expect(store.fetchJobStatus()).resolves.toBeNull()
    expect(axios.get).not.toHaveBeenCalled()

    const jobId = 'missing'
    store.job = { jobId, status: 'QUEUED' }
    axios.get.mockRejectedValue({ response: { status: 404 } })
    store.pollJob(jobId)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.error).toBe('Gagal memantau status pemisahan stem')
    expect(store.polling).toBe(false)
  })
})
