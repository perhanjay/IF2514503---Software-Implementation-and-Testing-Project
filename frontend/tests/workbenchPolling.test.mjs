import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import axios from 'axios'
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
})
