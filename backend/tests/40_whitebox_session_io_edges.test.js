import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { it } from 'node:test'
import AdmZip from 'adm-zip'
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { BUCKET_NAME, s3Client } from '../src/config/s3.js'
import { UPLOAD_TEMP_DIR } from '../src/middlewares/upload.js'
import { SessionService } from '../src/services/sessionService.js'
import { HEADER_INSPECTION_BYTES } from '../src/utils/s3AudioMeta.js'

const sessionId = '99999999-9999-4999-8999-999999999999'
const userId = 'session-io-owner'
const maxFileBytes = 250 * 1024 * 1024
const stagingKey = `sessions/${sessionId}/staging/input.wav`
const rawKey = `sessions/${sessionId}/raw/input.wav`

function mockPrisma(t, target, name, implementation) {
  const original = target[name]
  const method = t.mock.fn(implementation)
  target[name] = method
  t.after(() => { target[name] = original })
  return method
}

function stagedSession(fileName = 'input.wav') {
  return {
    id: sessionId,
    userId,
    status: 'UPLOADING',
    tracks: [{ id: 'input-track', fileName, originalStorageKey: stagingKey, status: 'PENDING' }],
  }
}

function wavWithOptionalPadding(paddingBytes = 0) {
  const dataBytes = 4800
  const chunkBytes = paddingBytes ? 8 + paddingBytes : 0
  const wav = Buffer.alloc(44 + chunkBytes + dataBytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVE', 8)
  if (paddingBytes) {
    wav.write('JUNK', 12)
    wav.writeUInt32LE(paddingBytes, 16)
  }
  const formatOffset = 12 + chunkBytes
  wav.write('fmt ', formatOffset)
  wav.writeUInt32LE(16, formatOffset + 4)
  wav.writeUInt16LE(1, formatOffset + 8)
  wav.writeUInt16LE(1, formatOffset + 10)
  wav.writeUInt32LE(48000, formatOffset + 12)
  wav.writeUInt32LE(96000, formatOffset + 16)
  wav.writeUInt16LE(2, formatOffset + 20)
  wav.writeUInt16LE(16, formatOffset + 22)
  wav.write('data', formatOffset + 24)
  wav.writeUInt32LE(dataBytes, formatOffset + 28)
  return wav
}

async function readZip(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return new AdmZip(Buffer.concat(chunks))
}

it('rejects unsupported presigned upload MIME types before persisting the manifest', async (t) => {
  const transaction = mockPrisma(t, prisma, '$transaction', async () => assert.fail('unexpected transaction'))
  await assert.rejects(SessionService.initSession(userId, 'Invalid MIME', [
    { name: 'input.wav', size: 4800, type: 'text/plain' },
  ]), { statusCode: 400, message: /Tipe MIME.*tidak didukung/ })
  assert.equal(transaction.mock.callCount(), 0)
})

it('retries a bounded WAV read when the format chunk follows the inspected range', async (t) => {
  const session = stagedSession()
  const wav = wavWithOptionalPadding(HEADER_INSPECTION_BYTES)
  const bodies = []
  mockPrisma(t, prisma.session, 'findUnique', async () => session)
  const claim = mockPrisma(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  const makeReady = mockPrisma(t, prisma.session, 'update', async ({ data }) => ({ ...session, ...data }))
  const promote = mockPrisma(t, prisma.track, 'update', async () => ({}))
  const preview = t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
  const send = t.mock.method(s3Client, 'send', async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: wav.length }
    if (command instanceof GetObjectCommand) {
      const bytes = command.input.Range ? wav.subarray(0, HEADER_INSPECTION_BYTES) : wav
      const body = Readable.from([bytes], { objectMode: false })
      bodies.push(body)
      return { Body: body }
    }
    assert.ok(command instanceof CopyObjectCommand || command instanceof DeleteObjectCommand)
    return {}
  })

  const { session: ready } = await SessionService.completeUpload(sessionId, userId)
  assert.deepEqual(makeReady.mock.calls[0].arguments[0].data, { status: 'READY', sampleRate: 48000, bitDepth: 16 })
  const [{ data }] = promote.mock.calls[0].arguments
  assert.equal(data.durationSec, 0.05)
  assert.equal(data.isStereo, false)
  assert.equal(data.status, 'ANALYZED')
  assert.match(data.originalStorageKey, /\/raw\/.*input\.wav$/)
  assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => [command.constructor, command.input]), [
    [HeadObjectCommand, { Bucket: BUCKET_NAME, Key: stagingKey }],
    [GetObjectCommand, { Bucket: BUCKET_NAME, Key: stagingKey, Range: `bytes=0-${HEADER_INSPECTION_BYTES - 1}` }],
    [GetObjectCommand, { Bucket: BUCKET_NAME, Key: stagingKey }],
    [CopyObjectCommand, { Bucket: BUCKET_NAME, Key: data.originalStorageKey, CopySource: `${BUCKET_NAME}/${stagingKey}` }],
    [DeleteObjectCommand, { Bucket: BUCKET_NAME, Key: stagingKey }],
  ])
  assert.ok(bodies.every((body) => body.destroyed))
  assert.equal(claim.mock.callCount(), 1)
  assert.deepEqual(preview.mock.calls[0].arguments, [ready.id, ready.tracks])
})

it('reads SDK byte-array metadata for MP3 without assigning it a PCM bit depth', async (t) => {
  const session = stagedSession('input.mp3')
  session.tracks[0].originalStorageKey = stagingKey.replace('.wav', '.mp3')
  const mp3 = await fs.readFile(new URL('./fixtures/workbench-tone.mp3', import.meta.url))
  mockPrisma(t, prisma.session, 'findUnique', async () => session)
  mockPrisma(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  const finish = mockPrisma(t, prisma.session, 'update', async ({ data }) => ({ ...session, ...data }))
  const promote = mockPrisma(t, prisma.track, 'update', async () => ({}))
  t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
  const toBytes = t.mock.fn(async () => Uint8Array.from(mp3))
  t.mock.method(s3Client, 'send', async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: mp3.length }
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: toBytes } }
    assert.ok(command instanceof CopyObjectCommand || command instanceof DeleteObjectCommand)
    return {}
  })

  const result = await SessionService.completeUpload(sessionId, userId)
  assert.equal(result.session.bitDepth, null)
  assert.equal(result.session.status, 'READY')
  assert.ok(result.session.sampleRate > 0)
  assert.ok(promote.mock.calls[0].arguments[0].data.durationSec > 0)
  assert.equal(finish.mock.callCount(), 1)
  assert.equal(toBytes.mock.callCount(), 1)
})

it('leaves the upload retryable when the storage response body is unreadable', async (t) => {
  mockPrisma(t, prisma.session, 'findUnique', async () => stagedSession())
  const writeStatus = mockPrisma(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  const promote = mockPrisma(t, prisma.track, 'update', async () => assert.fail('unexpected track promotion'))
  t.mock.method(s3Client, 'send', async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 4800 }
    assert.ok(command instanceof GetObjectCommand)
    return { Body: {} }
  })

  await assert.rejects(SessionService.completeUpload(sessionId, userId), { statusCode: 400, message: /Stream objek audio tidak valid/ })
  assert.deepEqual(writeStatus.mock.calls.map(({ arguments: [query] }) => query), [
    { where: { id: sessionId, status: 'UPLOADING' }, data: { status: 'PROCESSING' } },
    { where: { id: sessionId, status: 'PROCESSING' }, data: { status: 'UPLOADING' } },
  ])
  assert.equal(promote.mock.callCount(), 0)
})

it('rejects over-budget direct uploads before reading files or writing database records', async (t) => {
  const create = mockPrisma(t, prisma.session, 'create', async () => assert.fail('unexpected session creation'))
  const stat = t.mock.method(fs, 'stat', async () => assert.fail('upload was read before checking sizes'))
  const files = ['bass.wav', 'kick.wav', 'snare.wav'].map((originalname) => ({
    originalname,
    size: maxFileBytes,
  }))

  await assert.rejects(SessionService.uploadDirect(userId, '', files), {
    statusCode: 400,
    message: /Total ukuran unggahan melebihi batas maksimal 500 MB/,
  })
  assert.equal(create.mock.callCount(), 0)
  assert.equal(stat.mock.callCount(), 0)
})

it('removes an oversized disk upload even if its recorded size is smaller', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-oversized-upload-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const uploadPath = path.join(dir, 'input.wav')
  await fs.writeFile(uploadPath, '')
  await fs.truncate(uploadPath, maxFileBytes + 1)
  const create = mockPrisma(t, prisma.session, 'create', async () => assert.fail('unexpected session creation'))
  await assert.rejects(SessionService.uploadDirect(userId, '', [
    { originalname: 'input.wav', size: 44, path: uploadPath },
  ]), { statusCode: 400, message: /batas maksimal 250 MB/ })
  assert.equal(create.mock.callCount(), 0)
  await assert.rejects(fs.access(uploadPath), { code: 'ENOENT' })
})

it('rejects a direct upload descriptor without a body', async (t) => {
  const create = mockPrisma(t, prisma.session, 'create', async () => assert.fail('unexpected session creation'))
  await assert.rejects(SessionService.uploadDirect(userId, '', [{ originalname: 'missing.wav' }]), {
    statusCode: 400,
    message: /Berkas audio rusak atau korup/,
  })
  assert.equal(create.mock.callCount(), 0)
})

it('accepts a multipart ZIP by MIME type and defaults the title and standalone WAV MIME type', async (t) => {
  const wav = wavWithOptionalPadding()
  const zip = new AdmZip()
  zip.addFile('mix/drums.wav', wav)
  const create = mockPrisma(t, prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data }))
  const session = { id: sessionId, tracks: [], status: 'READY' }
  mockPrisma(t, prisma.session, 'update', async () => ({}))
  mockPrisma(t, prisma.session, 'findUnique', async () => session)
  const addTrack = mockPrisma(t, prisma.track, 'create', async ({ data }) => data)
  t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
  const send = t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof PutObjectCommand)
    return {}
  })

  assert.deepEqual(await SessionService.uploadDirect(userId, '', [
    { mimetype: 'application/x-zip-compressed', buffer: zip.toBuffer() },
    { originalname: 'bass.wav', buffer: wav },
  ]), { session })
  assert.match(create.mock.calls[0].arguments[0].data.title, /^Session .+/)
  assert.deepEqual(addTrack.mock.calls.map(({ arguments: [{ data }] }) => data.fileName), ['drums.wav', 'bass.wav'])
  assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => command.input.ContentType), ['audio/wav', 'audio/wav'])
  await assert.rejects(fs.access(send.mock.calls[0].arguments[0].input.Body.path), { code: 'ENOENT' })
})

it('clears the extracted files if combined archive and standalone tracks exceed the limit', async (t) => {
  const wav = wavWithOptionalPadding()
  const zip = new AdmZip()
  for (let index = 0; index < 50; index++) zip.addFile(`track-${index}.wav`, wav)
  const create = mockPrisma(t, prisma.session, 'create', async () => assert.fail('unexpected session creation'))
  const writeFile = t.mock.method(fs, 'writeFile')

  await assert.rejects(SessionService.uploadDirect(userId, '', [
    { originalname: 'archive.zip', buffer: zip.toBuffer() },
    { originalname: 'extra.wav', buffer: wav },
  ]), { statusCode: 400, message: /Maksimal 50 berkas audio per sesi/ })
  assert.equal(create.mock.callCount(), 0)
  assert.equal(writeFile.mock.callCount(), 50)
  for (const { arguments: [name] } of writeFile.mock.calls) {
    assert.equal(path.dirname(name), UPLOAD_TEMP_DIR)
    await assert.rejects(fs.access(name), { code: 'ENOENT' })
  }
})

it('checks promoted keys without assuming that legacy track durations exist', async (t) => {
  const session = { ...stagedSession(), status: 'READY', sampleRate: 48000, bitDepth: 24 }
  mockPrisma(t, prisma.session, 'findUnique', async () => session)
  const update = mockPrisma(t, prisma.session, 'update', async () => {})
  let scanned = []
  mockStudioWorker(t, '--verify-integrity-stdin', async (payload) => {
    assert.deepEqual(payload, { tracks: [{ fileName: 'input.wav', originalStorageKey: rawKey }] })
    return Response.json({ tracks: scanned })
  })
  const send = t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    assert.equal(command.input.Key, rawKey)
    return {}
  })

  for (const pendingKey of [stagingKey, null]) {
    session.tracks[0].originalStorageKey = pendingKey
    await assert.rejects(SessionService.verifySession(sessionId, userId), {
      statusCode: 409,
      message: /Unggahan sesi belum selesai/,
    })
  }
  assert.equal(send.mock.callCount(), 0)
  session.tracks[0].originalStorageKey = rawKey
  await assert.rejects(SessionService.verifySession(sessionId, userId), { statusCode: 502 })
  assert.equal(update.mock.callCount(), 0)
  scanned = [{ sampleRate: 48000, bitDepth: 16, frames: 24000, audible: true }]
  const { verificationSummary } = await SessionService.verifySession(sessionId, userId)
  assert.equal(send.mock.callCount(), 2)
  assert.deepEqual(update.mock.calls[0].arguments[0].data, { sampleRate: 48000, bitDepth: 16 })
  assert.equal(verificationSummary.durationDeviationSec, 0)
  assert.equal(verificationSummary.isZeroAligned, true)
  assert.equal(verificationSummary.status, 'PASSED')
})

it('counts only successfully deleted objects during abandoned-upload cleanup', async (t) => {
  const missingObject = new Error('temporary storage failure')
  const keys = [stagingKey, 'repaired/input.flac', 'raw/preview.mp3', 'repaired/preview.mp3']
  const session = stagedSession()
  const [originalStorageKey, repairedStorageKey, rawPreviewKey, repairedPreviewKey] = keys
  Object.assign(session.tracks[0], { originalStorageKey, repairedStorageKey, rawPreviewKey, repairedPreviewKey })
  mockPrisma(t, prisma.session, 'findMany', async () => [session])
  const removeSession = mockPrisma(t, prisma.session, 'deleteMany', async () => ({ count: 1 }))
  const warn = t.mock.method(console, 'warn', () => {})
  const send = t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof DeleteObjectCommand)
    if (command.input.Key === rawPreviewKey) throw missingObject
    return {}
  })
  assert.deepEqual(await SessionService.cleanupAbandonedUploads(), { deletedSessions: 1, deletedObjects: 3 })
  assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => command.input.Key).sort(), [...keys].sort())
  assert.deepEqual(removeSession.mock.calls[0].arguments[0].where, { id: sessionId, status: 'UPLOADING' })
  assert.equal(warn.mock.calls[0].arguments[1], missingObject.message)
})

it('streams stored repaired FLAC and WAV byte for byte', async (t) => {
  mockPrisma(t, prisma.session, 'findUnique', async () => ({
    id: sessionId,
    userId,
    status: 'REPAIRED',
    tracks: [
      { id: 'one', repairedStorageKey: 'repaired/snare.flac' },
      { id: 'two', fileName: 'Overhead', repairedStorageKey: 'repaired/overhead.wav' },
    ],
  }))
  const flacBytes = Buffer.from('fLaC sample bytes')
  const wavBytes = wavWithOptionalPadding()
  const send = t.mock.method(s3Client, 'send', async (command) => {
    const bytes = command.input.Key === 'repaired/snare.flac' ? flacBytes : wavBytes
    if (command instanceof HeadObjectCommand) return { ContentLength: bytes.length }
    assert.ok(command instanceof GetObjectCommand)
    return { Body: Readable.from([bytes]) }
  })
  const remove = t.mock.method(fs, 'rm')

  const result = await SessionService.downloadSessionRepairedZip(sessionId, userId, { stream: true, format: '' })
  assert.equal(result.filename, 'Polaris_Session_Session_Repaired.zip')
  const closed = once(result.stream, 'close')
  const zip = await readZip(result.stream)
  assert.deepEqual(zip.getEntries().map((entry) => entry.entryName), ['FIXED_track_one.flac', 'FIXED_Overhead.wav'])
  assert.deepEqual(zip.readFile('FIXED_track_one.flac'), flacBytes)
  assert.deepEqual(zip.readFile('FIXED_Overhead.wav'), wavBytes)
  assert.equal(send.mock.callCount(), 4)
  await closed
  assert.equal(remove.mock.callCount(), 1)
  await remove.mock.calls[0].result
  await assert.rejects(fs.access(remove.mock.calls[0].arguments[0]), { code: 'ENOENT' })
})

it('rejects unusable ZIP sources before reading any audio bytes', async (t) => {
  const track = { id: 'one', repairedStorageKey: 'repaired/snare.flac' }
  mockPrisma(t, prisma.session, 'findUnique', async () => ({
    id: sessionId, userId, status: 'REPAIRED', tracks: [track],
  }))
  let headOutcome = {}
  const send = t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    if (headOutcome instanceof Error) throw headOutcome
    return headOutcome
  })
  const download = () => SessionService.downloadSessionRepairedZip(sessionId, userId, { stream: true })
  for (const outcome of [
    { ContentLength: 0 },
    Object.assign(new Error('Object missing'), { name: 'NoSuchKey' }),
    Object.assign(new Error('Storage returned 404'), { $metadata: { httpStatusCode: 404 } }),
  ]) {
    headOutcome = outcome
    await assert.rejects(download, { statusCode: 409 })
  }
  const storageOutage = new Error('Storage unavailable')
  headOutcome = storageOutage
  await assert.rejects(download, (error) => error === storageOutage)

  delete track.repairedStorageKey
  await assert.rejects(download, { statusCode: 409 })
  track.originalStorageKey = 'raw/snare.wav'
  track.repairedStorageKey = track.originalStorageKey
  await assert.rejects(download, { statusCode: 409 })
  assert.equal(send.mock.callCount(), 4)
})

it('rejects before opening a download when a later master is gone and no newer repair is available', async (t) => {
  mockPrisma(t, prisma.session, 'findUnique', async () => ({
    id: sessionId,
    userId,
    status: 'REPAIRED',
    tracks: [
      { id: 'one', fileName: 'Snare.wav', repairedStorageKey: 'repaired/snare.flac' },
      { id: 'two', fileName: 'Room.wav', repairedStorageKey: 'repaired/room.flac' },
    ],
  }))
  const missing = Object.assign(new Error('Object deleted after HEAD'), { name: 'NoSuchKey' })
  t.mock.method(s3Client, 'send', async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 24 }
    assert.ok(command instanceof GetObjectCommand)
    if (command.input.Key === 'repaired/room.flac') throw missing
    return { Body: Buffer.from('fLaC sample bytes') }
  })

  const remove = t.mock.method(fs, 'rm')
  await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, userId, { stream: true, format: 'flac24' }), {
    statusCode: 409, message: /berkas audio.*tidak tersedia/i,
  })
  assert.equal(remove.mock.callCount(), 1)
  await assert.rejects(fs.access(remove.mock.calls[0].arguments[0]), { code: 'ENOENT' })
})

it('cleans up the staged ZIP when the client cancels before the response starts', async (t) => {
  mockPrisma(t, prisma.session, 'findUnique', async () => ({
    id: sessionId,
    userId,
    status: 'REPAIRED',
    tracks: [{ id: 'one', fileName: 'Snare.wav', repairedStorageKey: 'repaired/snare.flac' }],
  }))
  const reading = Promise.withResolvers()
  const controller = new AbortController()
  const { signal } = controller
  const remove = t.mock.method(fs, 'rm')
  t.mock.method(s3Client, 'send', async (command, options) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 24 }
    assert.ok(command instanceof GetObjectCommand)
    assert.equal(options.abortSignal, signal)
    reading.resolve()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })

  const downloading = SessionService.downloadSessionRepairedZip(sessionId, userId, { stream: true, signal })
  await Promise.race([reading.promise, downloading.then(() => assert.fail('ZIP finished before cancellation'))])
  controller.abort()
  await assert.rejects(downloading, { name: 'AbortError' })
  assert.equal(remove.mock.callCount(), 1)
  await assert.rejects(fs.access(remove.mock.calls[0].arguments[0]), { code: 'ENOENT' })
})

function mockStudioWorker(t, expectedMode, handler) {
  for (const [key, value] of Object.entries({
    PYTHON_WORKER_MODE: 'daemon',
    PYTHON_WORKER_URL: 'http://worker.test',
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://worker.test/run')
    const { mode, payload } = JSON.parse(options.body)
    assert.equal(mode, expectedMode)
    return handler(payload)
  })
}

function mockExportWorker(t, handler) {
  const repairedStorageKey = 'repaired/input.wav'
  mockPrisma(t, prisma.session, 'findUnique', async () => ({
    id: sessionId,
    userId,
    title: 'Streaming Mix',
    status: 'REPAIRED',
    tracks: [{ id: 'input', originalStorageKey: rawKey, repairedStorageKey }],
  }))
  t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    assert.equal(command.input.Key, repairedStorageKey)
    return { ContentLength: 24 }
  })
  return mockStudioWorker(t, '--export-stdin', (payload) => {
    assert.equal(payload.items.length, 1)
    assert.equal(payload.items[0].sourceStorageKey, repairedStorageKey)
    return handler(payload.items[0])
  })
}

it('streams converted files with request naming defaults and removes completed exports', async (t) => {
  const bytes = Buffer.from('converted mp3 bytes')
  let outputPath
  const fetch = mockExportWorker(t, async (item) => {
    assert.equal(item.fileName, 'FIXED_track_input.wav')
    assert.equal(item.targetFormat, 'mp3_320')
    assert.equal(item.bitrateKbps, 320)
    outputPath = item.outputPath
    await fs.writeFile(outputPath, bytes)
    return Response.json({ items: [{ outputPath }] })
  })
  const remove = t.mock.method(fs, 'rm')

  const { filename, stream } = await SessionService.downloadSessionRepairedZip(sessionId, userId, {
    stream: true,
    format: ' MP3_320 ',
  })
  assert.equal(filename, 'Polaris_Session_Streaming_Mix_Repaired.zip')
  const zip = await readZip(stream)
  assert.deepEqual(zip.getEntries().map((entry) => entry.entryName), ['FIXED_track_input.mp3'])
  assert.deepEqual(zip.readFile('FIXED_track_input.mp3'), bytes)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(remove.mock.callCount(), 1)
  assert.equal(remove.mock.calls[0].arguments[0], path.dirname(outputPath))
  await remove.mock.calls[0].result
  await assert.rejects(fs.access(path.dirname(outputPath)), { code: 'ENOENT' })
})

it('removes partially converted files and propagates the worker failure', async (t) => {
  let outputPath
  const fetch = mockExportWorker(t, async (item) => {
    outputPath = item.outputPath
    await fs.writeFile(outputPath, 'partial converted audio')
    return Response.json({ error: 'conversion failed after writing output' }, { status: 422 })
  })

  await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, userId, { format: 'flac24' }), {
    statusCode: 422,
    message: 'conversion failed after writing output',
  })
  assert.equal(fetch.mock.callCount(), 1)
  await assert.rejects(fs.access(path.dirname(outputPath)), { code: 'ENOENT' })
})
