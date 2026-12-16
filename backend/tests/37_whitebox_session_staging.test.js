import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { BUCKET_NAME, s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'

const sessionId = '77777777-7777-4777-8777-777777777777'
const userId = 'staging-owner'
const stagingPrefix = `sessions/${sessionId}/staging/`
const rawPrefix = `sessions/${sessionId}/raw/`
const maxFileBytes = 250 * 1024 * 1024
const claimUpload = {
  where: { id: sessionId, status: 'UPLOADING' },
  data: { status: 'PROCESSING' },
}
const resumeUpload = {
  where: { id: sessionId, status: 'PROCESSING' },
  data: { status: 'UPLOADING' },
}

function stagingTrack(overrides = {}) {
  return {
    id: 'track-01',
    fileName: "Lead (take 1).wav",
    originalStorageKey: `${stagingPrefix}Lead (take 1).wav`,
    status: 'PENDING',
    ...overrides,
  }
}

function stagingSession(overrides = {}) {
  return {
    id: sessionId,
    userId,
    status: 'UPLOADING',
    tracks: [stagingTrack()],
    ...overrides,
  }
}

function mockPrismaMethod(t, target, name, implementation) {
  const original = target[name]
  const method = t.mock.fn(implementation)
  target[name] = method
  t.after(() => { target[name] = original })
  return method
}

function stereoWav() {
  const sampleRate = 44100
  const dataBytes = sampleRate
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 4, 28)
  wav.writeUInt16LE(4, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataBytes, 40)
  return wav
}

describe('presigned session upload staging and retry', () => {
  it('rejects a missing manifest and malformed file descriptors before starting a transaction', async (t) => {
    const transaction = mockPrismaMethod(t, prisma, '$transaction', async () => assert.fail('invalid manifest started a transaction'))

    for (const [manifest, message] of [
      [null, /Daftar berkas file audio wajib/],
      [[null], /Nama berkas audio tidak valid/],
      [[{ name: '   ', size: 1 }], /Nama berkas audio tidak valid/],
      [[{ name: 123, size: 1 }], /Nama berkas audio tidak valid/],
    ]) {
      await assert.rejects(SessionService.initSession(userId, '', manifest), { statusCode: 400, message })
    }
    assert.equal(transaction.mock.callCount(), 0)
  })

  it('accepts legacy fileName and octet-stream uploads while assigning a default title', async (t) => {
    const { mock } = t
    const createSession = mock.fn(async ({ data }) => ({ id: sessionId, ...data }))
    const createTrack = mock.fn(async ({ data }) => data)
    mockPrismaMethod(t, prisma, '$transaction', async (callback) => callback({
      session: { create: createSession },
      track: { create: createTrack },
    }))

    const { session, presignedUrls } = await SessionService.initSession(userId, null, [
      { fileName: '   Lead Vocal.WAV ', size: '1000', type: ' APPLICATION/OCTET-STREAM ' },
      { fileName: 'overhead.aiff', size: 2000 },
    ])

    assert.match(session.title, /^Mixing Session .+/)
    assert.equal(session.status, 'UPLOADING')
    assert.equal(session.userId, userId)
    assert.deepEqual(presignedUrls.map(({ fileName, contentType }) => ({ fileName, contentType })), [
      { fileName: 'Lead Vocal.WAV', contentType: 'application/octet-stream' },
      { fileName: 'overhead.aiff', contentType: 'audio/aiff' },
    ])
    assert.equal(createSession.mock.callCount(), 1)
    assert.equal(createTrack.mock.callCount(), 2)
    for (const [index, result] of presignedUrls.entries()) {
      const [{ data }] = createTrack.mock.calls[index].arguments
      assert.equal(data.sessionId, sessionId)
      assert.equal(data.status, 'PENDING')
      assert.equal(data.id, result.trackId)
      assert.equal(data.originalStorageKey, result.fileKey)
      assert.ok(result.fileKey.startsWith(`${stagingPrefix}${result.trackId}-`))
      assert.equal(decodeURIComponent(new URL(result.uploadUrl).pathname), `/${BUCKET_NAME}/${result.fileKey}`)
    }
    assert.ok(presignedUrls[0].fileKey.endsWith('Lead_Vocal.WAV'))
  })

  it('rejects invalid, missing, busy, closed, and empty sessions before claiming the upload', async (t) => {
    const { mock } = t
    let session = null
    const findSession = mockPrismaMethod(t, prisma.session, 'findUnique', async () => session)
    const claim = mockPrismaMethod(t, prisma.session, 'updateMany', async () => assert.fail('invalid session claimed'))
    const send = mock.method(s3Client, 'send', async () => assert.fail('invalid session reached storage'))

    await assert.rejects(SessionService.completeUpload('invalid-id', userId), { statusCode: 404 })
    assert.equal(findSession.mock.callCount(), 0)
    await assert.rejects(SessionService.completeUpload(sessionId, userId), { statusCode: 404 })
    for (const [overrides, statusCode] of [
      [{ status: 'PROCESSING' }, 409],
      [{ status: 'EXPIRED' }, 400],
      [{ status: 'FAILED' }, 400],
      [{ tracks: [] }, 400],
      [{ tracks: null }, 400],
    ]) {
      session = stagingSession(overrides)
      await assert.rejects(SessionService.completeUpload(sessionId, userId), { statusCode })
    }
    assert.equal(claim.mock.callCount(), 0)
    assert.equal(send.mock.callCount(), 0)
  })

  it('returns the completed session when another request wins the upload claim', async (t) => {
    const { mock } = t
    const initial = stagingSession()
    const completed = stagingSession({ status: 'REPAIRED' })
    const findSession = mockPrismaMethod(t, prisma.session, 'findUnique', async () => initial)
    findSession.mock.mockImplementationOnce(async () => completed, 1)
    const claim = mockPrismaMethod(t, prisma.session, 'updateMany', async () => ({ count: 0 }))
    const send = mock.method(s3Client, 'send', async () => assert.fail('claimed upload touched storage'))

    assert.deepEqual(await SessionService.completeUpload(sessionId, userId), {
      session: completed,
      alreadyCompleted: true,
    })
    assert.deepEqual(findSession.mock.calls.map(({ arguments: args }) => args), [
      [{ where: { id: sessionId }, include: { tracks: true } }],
      [{ where: { id: sessionId }, include: { tracks: true } }],
    ])
    assert.deepEqual(claim.mock.calls.map(({ arguments: args }) => args[0]), [claimUpload])
    assert.equal(send.mock.callCount(), 0)
  })

  const missingObject = Object.assign(new Error('head found no object'), { $metadata: { httpStatusCode: 404 } })
  const storageFailure = new Error('storage temporarily unavailable')

  for (const { name, tracks, head, body, expected } of [
    {
      name: 'a track without a storage key',
      tracks: [stagingTrack({ originalStorageKey: null })],
      expected: { statusCode: 400, message: /tidak memiliki lokasi penyimpanan/ },
    },
    {
      name: 'a missing staging object reported by HTTP status',
      head: missingObject,
      expected: { statusCode: 400, message: /belum selesai diunggah/ },
    },
    {
      name: 'a storage outage',
      head: storageFailure,
      expected: (error) => error === storageFailure,
    },
    {
      name: 'a head response without a content length',
      head: {},
      expected: { statusCode: 400, message: /kosong atau rusak/ },
    },
    {
      name: 'an oversized object',
      head: { ContentLength: maxFileBytes + 1 },
      expected: { statusCode: 400, message: /batas maksimal 250 MB/ },
    },
    {
      name: 'a missing response body during metadata inspection',
      head: { ContentLength: 44 },
      body: undefined,
      expected: { statusCode: 400, message: /tidak memiliki konten yang dapat dibaca/ },
    },
    {
      name: 'a combined upload exceeding 500 MB',
      tracks: Array.from({ length: 3 }, (_, index) => stagingTrack({
        id: `track-${index}`,
        originalStorageKey: `${rawPrefix}track-${index}.wav`,
        durationSec: 1,
        status: 'ANALYZED',
      })),
      head: { ContentLength: maxFileBytes },
      body: stereoWav(),
      expected: { statusCode: 400, message: /Total ukuran unggahan melebihi batas maksimal 500 MB/ },
    },
  ]) {
    it(`releases the upload claim after inspecting ${name}`, async (t) => {
      const { mock } = t
      const session = stagingSession(tracks ? { tracks } : {})
      mockPrismaMethod(t, prisma.session, 'findUnique', async () => session)
      const updateStatus = mockPrismaMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
      const makeReady = mockPrismaMethod(t, prisma.session, 'update', async () => assert.fail('invalid session was marked READY'))
      const promoteTrack = mockPrismaMethod(t, prisma.track, 'update', async () => assert.fail('invalid track was promoted'))
      const send = mock.method(s3Client, 'send', async (command) => {
        if (command instanceof HeadObjectCommand) {
          if (head instanceof Error) throw head
          return head
        }
        if (command instanceof GetObjectCommand) return { Body: body }
        assert.fail(`unexpected storage write ${command.constructor.name}`)
      })

      await assert.rejects(SessionService.completeUpload(sessionId, userId), expected)
      assert.deepEqual(updateStatus.mock.calls.map(({ arguments: args }) => args[0]), [claimUpload, resumeUpload])
      assert.equal(makeReady.mock.callCount(), 0)
      assert.equal(promoteTrack.mock.callCount(), 0)
      assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => command.constructor), [
        ...Array.from({ length: head ? session.tracks.length : 0 }, () => HeadObjectCommand),
        ...Array.from({ length: head?.ContentLength === maxFileBytes && body ? session.tracks.length : Number(head?.ContentLength === 44) }, () => GetObjectCommand),
      ])
    })
  }

  it('preserves the inspection error when the database cannot release the upload claim', async (t) => {
    const { mock } = t
    mockPrismaMethod(t, prisma.session, 'findUnique', async () => stagingSession())
    const updateStatus = mockPrismaMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    updateStatus.mock.mockImplementationOnce(async () => { throw new Error('rollback write failed') }, 1)
    mock.method(s3Client, 'send', async () => { throw storageFailure })

    await assert.rejects(SessionService.completeUpload(sessionId, userId), (error) => error === storageFailure)
    assert.deepEqual(updateStatus.mock.calls.map(({ arguments: args }) => args[0]), [claimUpload, resumeUpload])
  })

  it('retries a promoted upload by checking the raw key and keeping the existing track', async (t) => {
    const { mock } = t
    const wav = stereoWav()
    const session = stagingSession()
    const track = session.tracks[0]
    const stagingKey = track.originalStorageKey
    const finalizeFailure = new Error('failed to record READY status')
    const cleanupFailure = new Error('staging object could not be deleted')
    mockPrismaMethod(t, prisma.session, 'findUnique', async () => session)
    const updateStatus = mockPrismaMethod(t, prisma.session, 'updateMany', async ({ where, data }) => {
      assert.equal(session.status, where.status)
      session.status = data.status
      return { count: 1 }
    })
    const finalize = mockPrismaMethod(t, prisma.session, 'update', async ({ data }) => Object.assign(session, data))
    finalize.mock.mockImplementationOnce(async () => { throw finalizeFailure })
    const promoteTrack = mockPrismaMethod(t, prisma.track, 'update', async ({ data }) => Object.assign(track, data))
    const schedulePreview = mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
    const warn = mock.method(console, 'warn', () => {})
    const send = mock.method(s3Client, 'send', async (command) => {
      if (command instanceof HeadObjectCommand) return { ContentLength: wav.length }
      if (command instanceof GetObjectCommand) return { Body: wav }
      if (command instanceof CopyObjectCommand) return {}
      if (command instanceof DeleteObjectCommand) throw cleanupFailure
      assert.fail(`unexpected storage command ${command.constructor.name}`)
    })

    await assert.rejects(SessionService.completeUpload(sessionId, userId), (error) => error === finalizeFailure)
    assert.equal(session.status, 'UPLOADING')
    assert.equal(track.status, 'ANALYZED')
    assert.equal(track.durationSec, 0.25)
    assert.equal(track.isStereo, true)
    assert.ok(track.originalStorageKey.startsWith(rawPrefix))
    assert.equal(schedulePreview.mock.callCount(), 0)

    assert.deepEqual(await SessionService.completeUpload(sessionId, userId), { session })
    assert.equal(session.status, 'READY')
    assert.equal(session.sampleRate, 44100)
    assert.equal(session.bitDepth, 16)
    assert.deepEqual(updateStatus.mock.calls.map(({ arguments: args }) => args[0]), [
      claimUpload, resumeUpload, claimUpload,
    ])
    assert.equal(promoteTrack.mock.callCount(), 1)
    assert.deepEqual(schedulePreview.mock.calls[0].arguments, [sessionId, [track]])
    assert.match(warn.mock.calls[0].arguments[0], /Staging Cleanup Warning/)
    assert.equal(warn.mock.calls[0].arguments[1], cleanupFailure.message)
    assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => [command.constructor, command.input.Key]), [
      [HeadObjectCommand, stagingKey],
      [GetObjectCommand, stagingKey],
      [CopyObjectCommand, track.originalStorageKey],
      [DeleteObjectCommand, stagingKey],
      [HeadObjectCommand, track.originalStorageKey],
      [GetObjectCommand, track.originalStorageKey],
    ])
    assert.equal(send.mock.calls[2].arguments[0].input.CopySource, `${BUCKET_NAME}/${stagingPrefix}Lead%20%28take%201%29.wav`)
  })
})
