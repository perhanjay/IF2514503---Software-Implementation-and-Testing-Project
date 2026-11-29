import { describe, expect, it, vi } from 'vitest'
import { uploadFileToPresignedUrl, classifySelectedSessionFiles } from '../src/utils/presignedUpload.js'

function makeFakeXhr({ status = 200, etag = '"abc123"', triggerError = false } = {}) {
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

  it('flags 403 responses as expired presigned URLs and surfaces network/CORS errors cleanly', async () => {
    const file = new File(['RIFF'], '02_Snare.wav', { type: 'audio/wav' })
    const expiredFake = makeFakeXhr({ status: 403 })
    await expect(
      uploadFileToPresignedUrl({
        file,
        uploadUrl: 'https://r2.example.com/expired',
        contentType: 'audio/wav',
        createXhr: () => expiredFake.xhr,
      })
    ).rejects.toMatchObject({ statusCode: 403, isExpired: true })

    const networkFake = makeFakeXhr({ triggerError: true })
    await expect(
      uploadFileToPresignedUrl({
        file,
        uploadUrl: 'https://r2.example.com/cors-fail',
        contentType: 'audio/wav',
        createXhr: () => networkFake.xhr,
      })
    ).rejects.toMatchObject({ statusCode: 0, isNetworkError: true })
  })

  it('classifies standalone audio, single zip, and rejects mixed or invalid selections', () => {
    const wavA = new File(['a'], 'kick.wav', { type: 'audio/wav' })
    const flacB = new File(['b'], 'bass.flac', { type: 'audio/flac' })
    const zipFile = new File(['z'], 'mix.zip', { type: 'application/zip' })
    const txtFile = new File(['t'], 'readme.txt', { type: 'text/plain' })

    expect(classifySelectedSessionFiles([wavA, flacB]).mode).toBe('direct-r2')
    expect(classifySelectedSessionFiles([zipFile]).mode).toBe('zip')
    expect(classifySelectedSessionFiles([zipFile, wavA]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([txtFile]).mode).toBe('invalid')
    expect(classifySelectedSessionFiles([]).mode).toBe('invalid')

    const tooBig = new File(['x'], 'huge.wav', { type: 'audio/wav' })
    Object.defineProperty(tooBig, 'size', { value: 251 * 1024 * 1024 })
    expect(classifySelectedSessionFiles([tooBig]).mode).toBe('invalid')
  })
})
