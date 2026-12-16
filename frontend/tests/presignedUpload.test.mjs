import { afterEach, describe, expect, it, vi } from 'vitest'
import { uploadFileToPresignedUrl, classifySelectedSessionFiles, inferAudioContentType } from '../src/utils/presignedUpload.js'

function makeFakeXhr({ status = 200, etag = '"abc123"', triggerError = false, triggerAbort = false } = {}) {
  const headers = {}
  let openArgs = null
  let sentBody = null
  const xhr = {
    status: 0,
    upload: {},
    open(method, url) {
      openArgs = [method, url]
    },
    setRequestHeader(name, value) {
      headers[name] = value
    },
    getResponseHeader(name) {
      return name.toLowerCase() === 'etag' ? etag : null
    },
    send(body) {
      sentBody = body
      queueMicrotask(() => {
        if (triggerAbort) {
          xhr.onabort?.()
          return
        }
        if (triggerError) {
          xhr.onerror?.(new Error('Network error'))
          return
        }
        xhr.upload.onprogress?.({ lengthComputable: true, loaded: body.size / 2, total: body.size })
        xhr.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size })
        xhr.status = status
        xhr.onload?.()
      })
    },
  }
  return { xhr, getOpenArgs: () => openArgs, getHeaders: () => headers, getSentBody: () => sentBody }
}

describe('presignedUpload helper', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('falls back to the file size and clamps inconsistent XHR progress', async () => {
    const file = new File(['audio'], 'take.wav')
    const onProgress = vi.fn()
    const xhr = {
      upload: {},
      status: 204,
      open: vi.fn(),
      setRequestHeader: vi.fn(),
      send: vi.fn(),
    }
    const XMLHttpRequest = vi.fn(function () { return xhr })
    vi.stubGlobal('XMLHttpRequest', XMLHttpRequest)

    const result = uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.test/take', onProgress })
    xhr.upload.onprogress(undefined)
    xhr.upload.onprogress({ lengthComputable: false, loaded: file.size + 10 })
    xhr.upload.onprogress({ lengthComputable: true, loaded: 3, total: 0 })
    xhr.onload()

    expect(XMLHttpRequest).toHaveBeenCalledOnce()
    expect(xhr.open).toHaveBeenCalledWith('PUT', 'https://r2.example.test/take', true)
    expect(xhr.send).toHaveBeenCalledWith(file)
    expect(onProgress.mock.calls).toEqual([
      [{ loaded: 0, total: file.size }],
      [{ loaded: file.size, total: file.size }],
      [{ loaded: 3, total: file.size }],
    ])
    await expect(result).resolves.toEqual({ status: 204, etag: null })
  })

  it('uses the declared audio type or falls back to WAV for unknown extensions', () => {
    expect(inferAudioContentType({ name: 'recording', type: ' Audio/FLAC ' })).toBe('audio/flac')
    expect(inferAudioContentType({ name: 'take.MP3', type: 'application/octet-stream' })).toBe('audio/mpeg')
    expect(inferAudioContentType({ name: 'recording' })).toBe('audio/wav')
    expect(classifySelectedSessionFiles()).toMatchObject({ mode: 'invalid', error: expect.stringContaining('Pilih minimal satu') })
    expect(classifySelectedSessionFiles([{}])).toMatchObject({ mode: 'invalid', error: expect.stringContaining('"unknown"') })
  })

  it('uploads via isolated PUT without Authorization header and reports byte progress', async () => {
    const file = new File(['RIFFtest'], '01_Kick.wav', { type: 'audio/wav' })
    const fake = makeFakeXhr({ status: 200, etag: '"etag-1"' })
    const progressEvents = []

    const res = await uploadFileToPresignedUrl({
      file,
      uploadUrl: 'https://r2.example.com/sessions/s1/staging/01_Kick.wav?X-Amz-Signature=xyz',
      contentType: 'audio/wav',
      onProgress: (p) => progressEvents.push(p),
      createXhr: () => fake.xhr,
    })

    expect(fake.getOpenArgs()).toEqual(['PUT', 'https://r2.example.com/sessions/s1/staging/01_Kick.wav?X-Amz-Signature=xyz'])
    expect(fake.getHeaders()).toEqual({ 'Content-Type': 'audio/wav' })
    expect(fake.getHeaders().Authorization).toBeUndefined()
    expect(fake.getSentBody()).toBe(file)
    expect(progressEvents.length).toBe(2)
    expect(progressEvents[1].loaded).toBe(file.size)
    expect(res).toEqual({ status: 200, etag: '"etag-1"' })
  })

  it('infers container Content-Type by extension when browser file.type is empty and handles 403/500/network/abort', async () => {
    expect(inferAudioContentType({ name: 'mix.flac', type: '' })).toBe('audio/flac')
    expect(inferAudioContentType({ name: 'mix.mp3', type: '' })).toBe('audio/mpeg')
    expect(inferAudioContentType({ name: 'mix.aiff', type: '' })).toBe('audio/aiff')
    expect(inferAudioContentType({ name: 'mix.wav', type: '' })).toBe('audio/wav')

    const file = new File(['RIFF'], '02_Snare.flac', { type: '' })
    const expiredFake = makeFakeXhr({ status: 403 })
    await expect(
      uploadFileToPresignedUrl({
        file,
        uploadUrl: 'https://r2.example.com/expired',
        createXhr: () => expiredFake.xhr,
      })
    ).rejects.toMatchObject({ statusCode: 403, isExpired: true })
    expect(expiredFake.getHeaders()['Content-Type']).toBe('audio/flac')

    const serverErrFake = makeFakeXhr({ status: 500 })
    await expect(
      uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.com/500', createXhr: () => serverErrFake.xhr })
    ).rejects.toMatchObject({ statusCode: 500 })

    const networkFake = makeFakeXhr({ triggerError: true })
    await expect(
      uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.com/cors-fail', createXhr: () => networkFake.xhr })
    ).rejects.toMatchObject({ statusCode: 0, isNetworkError: true })

    const abortFake = makeFakeXhr({ triggerAbort: true })
    await expect(
      uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.com/abort', createXhr: () => abortFake.xhr })
    ).rejects.toMatchObject({ statusCode: 0, isAborted: true })
  })

  it.each([
    [{ status: 403 }, { statusCode: 403, isExpired: true }],
    [{ status: 500 }, { statusCode: 500 }],
    [{ triggerError: true }, { statusCode: 0, isNetworkError: true }],
    [{ triggerAbort: true }, { statusCode: 0, isAborted: true }],
  ])('identifies failed uploads of unnamed audio (%j)', async (outcome, errorDetails) => {
    const file = new File(['audio'], '')
    const { xhr } = makeFakeXhr(outcome)

    await expect(uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.test/put', createXhr: () => xhr }))
      .rejects.toMatchObject({ ...errorDetails, message: expect.stringContaining('"berkas"') })
  })

  it('completes an upload when the XHR implementation has no progress target', async () => {
    const file = new File(['audio'], 'take.wav')
    const onProgress = vi.fn()
    const xhr = {
      status: 201,
      open: vi.fn(),
      setRequestHeader: vi.fn(),
      send: vi.fn(),
    }

    const result = uploadFileToPresignedUrl({ file, uploadUrl: 'https://r2.example.test/take', onProgress, createXhr: () => xhr })
    xhr.onload()
    await expect(result).resolves.toEqual({ status: 201, etag: null })
    expect(xhr.send).toHaveBeenCalledWith(file)
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('classifies standalone audio, single zip, and rejects dotfiles, empty, multi-zip, >50 files, >250MB, >500MB, or mixed selections', () => {
    const wavA = new File(['a'], 'kick.wav', { type: 'audio/wav' })
    const flacB = new File(['b'], 'bass.flac', { type: '' })
    const zipFile = new File(['z'], 'mix.zip', { type: 'application/zip' })
    const txtFile = new File(['t'], 'readme.txt', { type: 'text/plain' })
    const dotWav = new File(['d'], '.wav', { type: 'audio/wav' })
    const emptyWav = new File([], 'empty.wav', { type: 'audio/wav' })

    expect(classifySelectedSessionFiles([wavA, flacB]).mode).toBe('direct-r2')
    expect(classifySelectedSessionFiles([zipFile]).mode).toBe('zip')
    expect(classifySelectedSessionFiles([zipFile, wavA]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([zipFile, zipFile]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([txtFile]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([dotWav]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([emptyWav]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([]).mode).toBe('invalid')

    const tooMany = Array.from({ length: 51 }, (_, i) => new File(['x'], `t-${i}.wav`, { type: 'audio/wav' }))
    expect(classifySelectedSessionFiles(tooMany).mode).toBe('invalid')

    const tooBig = new File(['x'], 'huge.wav', { type: 'audio/wav' })
    Object.defineProperty(tooBig, 'size', { value: 251 * 1024 * 1024 })
    expect(classifySelectedSessionFiles([tooBig]).mode).toBe('invalid')

    const largeA = new File(['a'], 'a.wav', { type: 'audio/wav' })
    const largeB = new File(['b'], 'b.wav', { type: 'audio/wav' })
    const largeC = new File(['c'], 'c.wav', { type: 'audio/wav' })
    Object.defineProperty(largeA, 'size', { value: 200 * 1024 * 1024 })
    Object.defineProperty(largeB, 'size', { value: 200 * 1024 * 1024 })
    Object.defineProperty(largeC, 'size', { value: 150 * 1024 * 1024 })
    expect(classifySelectedSessionFiles([largeA, largeB, largeC]).mode).toBe('invalid')
  })
})
