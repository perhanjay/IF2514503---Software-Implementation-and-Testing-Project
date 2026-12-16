import { flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UploadSessionModal from '../src/views/UploadSessionModal.vue'
import { uploadFileToPresignedUrl } from '../src/utils/presignedUpload.js'

vi.mock('axios', () => ({ default: { post: vi.fn(), delete: vi.fn() } }))
vi.mock('../src/utils/presignedUpload.js', async (importOriginal) => ({
  ...await importOriginal(),
  uploadFileToPresignedUrl: vi.fn(),
}))

let wrapper

const submit = () => wrapper.get('[data-testid="upload-submit-btn"]')
const close = () => wrapper.get('[aria-label="Tutup Dialog"]')
const audio = (name = 'snare.wav') => new File(['RIFF'], name, { type: 'audio/wav' })

function press(key) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }))
}

async function select(files) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { configurable: true, value: files })
  await input.trigger('change')
}

function initialize(fileName = 'snare.wav', id = 'session-new') {
  return { data: {
    session: { id },
    presignedUrls: [{ trackId: 'track-1', fileName, uploadUrl: 'https://storage.example.test/track-1' }],
  } }
}

beforeEach(() => {
  vi.resetAllMocks()
  axios.delete.mockResolvedValue({})
  wrapper = mount(UploadSessionModal)
})

afterEach(() => wrapper.unmount())

describe('upload dialog controls and recovery', () => {
  it('handles drag states, file drops, manual titles, and dismissal via Escape or backdrop', async () => {
    const dropTarget = wrapper.get('.border-dashed')
    const restingClasses = dropTarget.classes()
    await dropTarget.trigger('dragover')
    expect(dropTarget.classes()).not.toEqual(restingClasses)
    await dropTarget.trigger('dragleave')
    expect(dropTarget.classes()).toEqual(restingClasses)
    await dropTarget.trigger('drop', { dataTransfer: { files: [] } })
    expect(submit().element.disabled).toBe(true)

    await dropTarget.trigger('drop', { dataTransfer: { files: [audio()] } })
    expect(wrapper.text()).toContain('snare.wav')
    await wrapper.get('#upload-session-title').setValue('Live take')
    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Unggahan ditolak' } } })
    await submit().trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenCalledWith('/api/v1/sessions/upload-init', expect.objectContaining({ title: 'Live take' }))
    expect(wrapper.text()).toContain('Unggahan ditolak')
    press('Enter')
    expect(wrapper.emitted('close')).toBeUndefined()
    press('Escape')
    await wrapper.trigger('click')
    expect(wrapper.emitted('close')).toEqual([[], []])
  })

  it('shows ZIP progress and prevents dismissal during the transfer', async () => {
    await select([new File(['PK'], 'mix.zip', { type: 'application/zip' })])
    let finish
    let progress
    axios.post.mockImplementationOnce((_url, _body, config) => {
      progress = config.onUploadProgress
      return new Promise((resolve) => { finish = resolve })
    })
    await submit().trigger('click')
    expect(wrapper.text()).toContain('15%')
    progress({ loaded: 30 })
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('15%')
    progress({ loaded: 100, total: 100 })
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('95%')
    press('Escape')
    await wrapper.trigger('click')
    expect(close().element.disabled).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
    finish({ data: { session: { id: 'zipped' } } })
    await flushPromises()
    expect(wrapper.emitted('uploaded')).toEqual([[{ id: 'zipped' }]])
    await close().trigger('click')
    expect(wrapper.emitted('close')).toEqual([[]])
  })

  it('cleans up an abandoned session when replacing its failed files', async () => {
    await select([audio()])
    axios.post.mockResolvedValueOnce(initialize())
    uploadFileToPresignedUrl.mockRejectedValueOnce(undefined)
    await submit().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Gagal mengunggah snare.wav')
    expect(wrapper.text()).toContain('0%')

    axios.delete.mockRejectedValueOnce(new Error('already deleted'))
    await select([audio('kick.wav')])
    expect(axios.delete).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/session-new')
    expect(wrapper.text()).toContain('kick.wav')
    expect(wrapper.text()).not.toContain('snare.wav')
    await close().trigger('click')
    expect(axios.delete).toHaveBeenCalledTimes(1)
  })

  it('reports repeated upload failures and restarts the whole session after expiry', async () => {
    await select([audio()])
    axios.post.mockResolvedValueOnce(initialize())
    uploadFileToPresignedUrl
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockRejectedValueOnce(new Error('connection still down'))
      .mockRejectedValueOnce(Object.assign(new Error('link expired'), { isExpired: true }))
      .mockResolvedValueOnce({})
    const retry = () => wrapper.findAll('button').find((button) => button.text() === 'Ulangi')
    await submit().trigger('click')
    await flushPromises()
    await retry().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('connection still down')
    await retry().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Sesi baru akan dibuat')
    expect(axios.delete).toHaveBeenCalledWith('/api/v1/sessions/session-new')

    axios.post.mockResolvedValueOnce(initialize('snare.wav', 'session-retry'))
    axios.post.mockResolvedValueOnce({ data: { session: { id: 'session-retry' } } })
    await retry().trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith('/api/v1/sessions/session-retry/complete-upload')
    expect(wrapper.emitted('uploaded')).toEqual([[{ id: 'session-retry' }]])
  })

  it('resubmits finalization after failure without uploading the stems again', async () => {
    await select([audio()])
    axios.post.mockResolvedValueOnce(initialize())
    axios.post.mockRejectedValueOnce({})
    uploadFileToPresignedUrl.mockResolvedValueOnce({})
    await submit().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Gagal mengunggah berkas sesi ke object storage')
    expect(wrapper.text()).toContain('Selesai')
    axios.post.mockResolvedValueOnce({ data: { session: { id: 'session-new' } } })
    await submit().trigger('click')
    await flushPromises()
    expect(uploadFileToPresignedUrl).toHaveBeenCalledTimes(1)
    expect(axios.post).toHaveBeenLastCalledWith('/api/v1/sessions/session-new/complete-upload')
    expect(wrapper.emitted('uploaded')).toEqual([[{ id: 'session-new' }]])
  })

  it.each([
    ['server response', { response: { data: { error: 'Verification unavailable' } } }, 'Verification unavailable'],
    ['network failure', new Error('Connection reset'), 'Connection reset'],
    ['unstructured error', {}, 'Gagal menyelesaikan unggahan sesi'],
  ])('waits for every failed stem and surfaces a finalization %s', async (_label, error, message) => {
    await select([audio(), audio('kick.wav')])
    const init = initialize()
    init.data.presignedUrls.push({ trackId: 'track-2', fileName: 'kick.wav', uploadUrl: 'https://storage.example.test/track-2' })
    axios.post.mockResolvedValueOnce(init)
    uploadFileToPresignedUrl
      .mockRejectedValueOnce(new Error('Snare failed'))
      .mockRejectedValueOnce(new Error('Kick failed'))
      .mockResolvedValue({})
    await submit().trigger('click')
    await flushPromises()
    const retries = () => wrapper.findAll('button').filter((button) => button.text() === 'Ulangi')
    expect(retries()).toHaveLength(2)
    await retries()[0].trigger('click')
    await flushPromises()
    expect(retries()).toHaveLength(1)
    expect(axios.post).toHaveBeenCalledTimes(1)

    axios.post.mockRejectedValueOnce(error)
    await retries()[0].trigger('click')
    await flushPromises()
    expect(axios.post).toHaveBeenLastCalledWith('/api/v1/sessions/session-new/complete-upload')
    expect(wrapper.text()).toContain(message)
    expect(wrapper.text()).toContain('Selesaikan Unggahan')
    expect(wrapper.emitted('uploaded')).toBeUndefined()
  })

  it.each([
    ['completes', (finish) => finish({})],
    ['also expires', (_finish, fail) => fail(Object.assign(new Error('also expired'), { isExpired: true }))],
    ['fails on the network', (_finish, fail) => fail(new Error('connection lost'))],
  ])('ignores an old parallel upload that %s after a sibling link expires', async (_outcome, settleUpload) => {
    await select([audio(), audio('kick.wav')])
    const init = initialize()
    init.data.presignedUrls.push({ trackId: 'track-2', fileName: 'kick.wav', uploadUrl: 'https://storage.example.test/track-2' })
    axios.post.mockResolvedValueOnce(init)
    let expire
    let finish
    let fail
    let reportProgress
    uploadFileToPresignedUrl
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { expire = reject }))
      .mockImplementationOnce(({ onProgress }) => {
        reportProgress = onProgress
        return new Promise((resolve, reject) => { finish = resolve; fail = reject })
      })
    await submit().trigger('click')
    await flushPromises()
    reportProgress({ loaded: 4 })
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('50%')

    expire(Object.assign(new Error('expired'), { isExpired: true }))
    await flushPromises()
    reportProgress({ loaded: 4 })
    settleUpload(finish, fail)
    await flushPromises()
    expect(wrapper.text()).toContain('Sesi baru akan dibuat')
    expect(wrapper.text()).toContain('0%')
    expect(wrapper.text()).not.toContain('Selesai')
    expect(axios.delete).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/session-new')
    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('uploaded')).toBeUndefined()
  })

  it.each([
    ['no links', undefined, 2],
    ['a partial set of links', initialize().data.presignedUrls, 1],
  ])('reports an upload failure if initialization returns %s', async (_label, presignedUrls, failedCount) => {
    await select([audio(), audio('kick.wav')])
    axios.post.mockResolvedValueOnce({ data: { session: { id: 'missing-links' }, presignedUrls } })
    uploadFileToPresignedUrl.mockImplementation(async ({ uploadUrl }) => {
      if (!uploadUrl) throw new Error('Tautan unggahan tidak tersedia')
    })

    await submit().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Tautan unggahan tidak tersedia')
    expect(wrapper.text()).toContain(`${failedCount} berkas gagal diunggah`)
    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('uploaded')).toBeUndefined()
    await close().trigger('click')
    expect(axios.delete).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/missing-links')
  })

  it('deduplicates submit and retry clicks in the same turn', async () => {
    await select([audio()])
    axios.post.mockResolvedValueOnce(initialize())
    uploadFileToPresignedUrl.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({})
    const submitButton = submit().element
    submitButton.click()
    submitButton.click()
    await flushPromises()
    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(uploadFileToPresignedUrl).toHaveBeenCalledTimes(1)

    axios.post.mockResolvedValueOnce({ data: { session: { id: 'session-new' } } })
    const retry = wrapper.findAll('button').find((button) => button.text() === 'Ulangi').element
    retry.click()
    retry.click()
    await flushPromises()
    expect(uploadFileToPresignedUrl).toHaveBeenCalledTimes(2)
    expect(axios.post).toHaveBeenLastCalledWith('/api/v1/sessions/session-new/complete-upload')
    expect(wrapper.emitted('uploaded')).toEqual([[{ id: 'session-new' }]])
  })
})
