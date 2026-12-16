import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3'
import AdmZip from 'adm-zip'
import prisma from '../src/config/prisma.js'
import redis from '../src/config/redis.js'
import { s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'
import { WalletService } from '../src/services/walletService.js'

const sessionId = '77777777-7777-4777-8777-777777777777'
const userId = 'session-edge-owner'
const maxFileBytes = 250 * 1024 * 1024
const rawTrack = {
  id: 'input-track',
  fileName: 'input.wav',
  originalStorageKey: 'raw/input.wav',
  instrumentLabel: 'Drums',
  isStereo: false,
  diagnosticResult: { healthStatus: 'Needs Repair' },
}

function mockDatabase(t, target, method, implementation) {
  const original = target[method]
  const mock = t.mock.fn(implementation)
  target[method] = mock
  t.after(() => { target[method] = original })
  return mock
}

function disallowDatabaseWrite(t, target, method) {
  return mockDatabase(t, target, method, async () => assert.fail(`unexpected database write: ${method}`))
}

function mockStudioJobTransactions(t) {
  mockDatabase(t, prisma, '$transaction', async (run) => run(prisma))
  mockDatabase(t, prisma.studioJob, 'upsert', async () => {})
  mockDatabase(t, prisma.studioJob, 'updateMany', async () => ({ count: 1 }))
}

function mockWorker(t, expectedMode, handler) {
  for (const [key, value] of Object.entries({
    PYTHON_WORKER_MODE: 'daemon',
    PYTHON_WORKER_URL: 'http://session-edge-worker.test',
  })) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  return t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://session-edge-worker.test/run')
    const { mode, payload } = JSON.parse(request.body)
    assert.equal(mode, expectedMode)
    return handler(payload)
  })
}

function sessionWith(overrides = {}) {
  return {
    id: sessionId,
    userId,
    title: 'Session Edges',
    status: 'READY',
    healthScore: 75,
    estimatedTokens: 5,
    tracks: [rawTrack],
    trackPairs: [],
    ...overrides,
  }
}

function mockStudioPersistence(t, initialSession = sessionWith()) {
  let session = initialSession
  let job
  mockDatabase(t, prisma.session, 'findUnique', async () => session)
  const update = mockDatabase(t, prisma.session, 'update', async ({ where, data }) => {
    assert.deepEqual(where, { id: sessionId })
    session = { ...session, ...data }
    return session
  })
  const jobKey = `studio:job:${sessionId}`
  const priorStatus = redis.status
  redis.status = 'ready'
  t.after(() => { redis.status = priorStatus })
  t.mock.method(redis, 'set', async (key, value) => {
    assert.equal(key, jobKey)
    job = value
    return 'OK'
  })
  t.mock.method(redis, 'get', async (key) => {
    assert.equal(key, jobKey)
    return job
  })
  return update
}

function writeData(mock) {
  return mock.mock.calls.map(({ arguments: [{ data }] }) => data)
}

function makeWav() {
  const dataLength = 4800
  const wav = Buffer.alloc(44 + dataLength)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(48000, 24)
  wav.writeUInt32LE(96000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataLength, 40)
  return wav
}

async function makeUploadDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-edge-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

it('rejects unnamed and absolute archive entries before extracting audio', async (t) => {
  const create = disallowDatabaseWrite(t, prisma.session, 'create')
  const extract = t.mock.method(fs, 'writeFile', async () => assert.fail('unsafe archive reached extraction'))
  for (const name of ['', 'invalid\0.wav', 'C:/input.wav', '/input.wav', '\\input.wav']) {
    const zip = new AdmZip()
    zip.addFile('input.wav', makeWav())
    zip.getEntry('input.wav').entryName = name

    await assert.rejects(SessionService.uploadDirect(userId, 'Invalid archive entry', [
      { originalname: 'input.zip', buffer: zip.toBuffer() },
    ]), { statusCode: 400, message: /jalur berkas tidak aman/ }, JSON.stringify(name))
  }
  assert.equal(extract.mock.callCount(), 0)
  assert.equal(create.mock.callCount(), 0)
})

it('rejects unnamed direct uploads without an audio or archive content type', async (t) => {
  const create = disallowDatabaseWrite(t, prisma.session, 'create')
  await assert.rejects(SessionService.uploadDirect(userId, '', [
    { mimetype: 'text/plain', buffer: Buffer.from('mix notes') },
  ]), { statusCode: 400, message: /Format berkas tidak didukung/ })
  assert.equal(create.mock.callCount(), 0)
})

it('enforces the per-file limit when the declared size of a memory upload is inaccurate', async (t) => {
  const create = disallowDatabaseWrite(t, prisma.session, 'create')
  const wav = makeWav()
  const buffer = Buffer.alloc(maxFileBytes + 1)
  wav.copy(buffer)

  await assert.rejects(SessionService.uploadDirect(userId, '', [
    { originalname: 'large.wav', buffer, size: wav.length },
  ]), { statusCode: 400, message: /batas maksimal 250 MB/ })
  assert.equal(create.mock.callCount(), 0)
})

it('enforces the total limit using actual disk sizes and removes rejected files', async (t) => {
  const directory = await makeUploadDirectory(t)
  const create = disallowDatabaseWrite(t, prisma.session, 'create')
  const wav = makeWav()
  const files = []
  for (const [index, actualBytes] of [maxFileBytes, maxFileBytes, wav.length].entries()) {
    const originalname = `stem-${index}.wav`
    const filePath = path.join(directory, originalname)
    await fs.writeFile(filePath, wav)
    // The trailing bytes are sparse so the size check does not require large fixture files.
    await fs.truncate(filePath, actualBytes)
    files.push({ originalname, path: filePath, size: wav.length })
  }

  await assert.rejects(SessionService.uploadDirect(userId, '', files), {
    statusCode: 400, message: /Total ukuran unggahan melebihi batas maksimal 500 MB/,
  })
  assert.equal(create.mock.callCount(), 0)
  assert.deepEqual(await fs.readdir(directory), [])
})

it('disposes the active file stream and removes an incomplete disk upload after a storage failure', async (t) => {
  const directory = await makeUploadDirectory(t)
  const filePath = path.join(directory, 'input.wav')
  const wav = makeWav()
  await fs.writeFile(filePath, wav)
  mockDatabase(t, prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data }))
  const remove = mockDatabase(t, prisma.session, 'delete', async () => ({ id: sessionId }))
  const createTrack = disallowDatabaseWrite(t, prisma.track, 'create')
  const failure = new Error('storage interrupted before consuming the body')
  let upload
  let removedKey
  t.mock.method(s3Client, 'send', async (command) => {
    if (command instanceof PutObjectCommand) {
      upload = command.input
      throw failure
    }
    assert.ok(command instanceof DeleteObjectCommand)
    removedKey = command.input.Key
    return {}
  })

  await assert.rejects(SessionService.uploadDirect(userId, '', [
    { originalname: 'input.wav', path: filePath, size: wav.length },
  ]), (err) => err === failure)
  assert.match(removedKey, /\/raw\/.*input\.wav$/)
  assert.equal(removedKey, upload.Key)
  assert.ok(upload.Body.destroyed)
  assert.deepEqual(remove.mock.calls[0].arguments, [{ where: { id: sessionId } }])
  assert.equal(createTrack.mock.callCount(), 0)
  assert.deepEqual(await fs.readdir(directory), [])
})

it('does not schedule preview work for tracks when the uploaded session has been removed', async (t) => {
  mockDatabase(t, prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data }))
  mockDatabase(t, prisma.session, 'update', async ({ data }) => ({ id: sessionId, ...data }))
  mockDatabase(t, prisma.session, 'findUnique', async () => null)
  mockDatabase(t, prisma.track, 'create', async ({ data }) => ({ id: rawTrack.id, ...data }))
  t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof PutObjectCommand)
    return {}
  })
  const schedule = t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})

  assert.deepEqual(await SessionService.uploadDirect(userId, '', [
    { originalname: 'input.wav', buffer: makeWav() },
  ]), { session: null })
  assert.deepEqual(schedule.mock.calls.map(({ arguments: args }) => args), [[sessionId, []]])
})

it('skips raw preview work without both a session and a usable track', async (t) => {
  const fetch = mockWorker(t, '--preview-stdin', async () => assert.fail('incomplete input reached worker'))
  assert.deepEqual(await SessionService.generateRawPreviews(null, [rawTrack]), [])
  assert.deepEqual(await SessionService.generateRawPreviews(sessionId, null), [])
  assert.deepEqual(await SessionService.generateRawPreviews(sessionId, [null, { originalStorageKey: 'raw/input.wav' }]), [])
  assert.equal(fetch.mock.callCount(), 0)
})

it('leaves preview storage unchanged when the worker omits its results', async (t) => {
  const fetch = mockWorker(t, '--preview-stdin', async (payload) => {
    assert.deepEqual(payload, {
      sessionId,
      tracks: [{ id: rawTrack.id, originalStorageKey: rawTrack.originalStorageKey }],
    })
    return Response.json({})
  })
  const update = disallowDatabaseWrite(t, prisma.track, 'updateMany')

  assert.deepEqual(await SessionService.generateRawPreviews(sessionId, [rawTrack]), [])
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(update.mock.callCount(), 0)
})

it('completes classification when the worker omits optional track and pair collections', async (t) => {
  const update = mockStudioPersistence(t)
  const claim = mockDatabase(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  mockStudioJobTransactions(t)
  mockWorker(t, '--classify-stdin', async () => Response.json({}))
  const label = disallowDatabaseWrite(t, prisma.track, 'update')
  const suggest = disallowDatabaseWrite(t, prisma.trackPair, 'create')
  const clear = mockDatabase(t, prisma.trackPair, 'deleteMany', async () => ({ count: 1 }))

  const queued = await SessionService.classifySession(sessionId, userId)
  await SessionService.waitForSessionJob(sessionId)
  const job = await SessionService.getSessionJobStatus(sessionId, userId)
  assert.equal(job.jobId, queued.jobId)
  assert.equal(job.status, 'COMPLETED')
  assert.deepEqual(writeData(claim), [{ status: 'PROCESSING' }])
  assert.deepEqual(writeData(update), [{ status: 'READY' }])
  assert.deepEqual(clear.mock.calls[0].arguments, [{ where: { sessionId, isConfirmed: false } }])
  assert.equal(label.mock.callCount(), 0)
  assert.equal(suggest.mock.callCount(), 0)
})

it('retains the session health assessment when the diagnostic worker omits per-track results', async (t) => {
  const update = mockStudioPersistence(t)
  const claim = mockDatabase(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  mockStudioJobTransactions(t)
  mockWorker(t, '--diagnose-stdin', async () => Response.json({
    sessionHealth: { health_score: 92, estimated_tokens: 4 },
  }))
  const diagnostic = disallowDatabaseWrite(t, prisma.diagnosticResult, 'upsert')

  const queued = await SessionService.diagnoseSession(sessionId, userId)
  await SessionService.waitForSessionJob(sessionId)
  const job = await SessionService.getSessionJobStatus(sessionId, userId)
  assert.equal(job.jobId, queued.jobId)
  assert.equal(job.status, 'COMPLETED')
  assert.equal(job.session.healthScore, 92)
  assert.deepEqual(writeData(claim), [{ status: 'PROCESSING' }])
  assert.deepEqual(writeData(update), [
    { status: 'READY', healthScore: 92, estimatedTokens: 4 },
  ])
  assert.equal(diagnostic.mock.callCount(), 0)
})

it('restores the session and publishes a diagnostic fallback when persistence fails without an error message', async (t) => {
  const update = mockStudioPersistence(t)
  const claim = mockDatabase(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  mockStudioJobTransactions(t)
  mockWorker(t, '--diagnose-stdin', async () => Response.json({
    tracksDiagnostics: [{ trackId: rawTrack.id, healthStatus: 'Clean' }],
    sessionHealth: { health_score: 92 },
  }))
  mockDatabase(t, prisma.diagnosticResult, 'upsert', async () => { throw new Error() })

  const queued = await SessionService.diagnoseSession(sessionId, userId)
  await SessionService.waitForSessionJob(sessionId)
  const job = await SessionService.getSessionJobStatus(sessionId, userId)
  assert.equal(job.jobId, queued.jobId)
  assert.equal(job.status, 'FAILED')
  assert.equal(job.error, 'Gagal menjalankan diagnostik DSP')
  assert.equal(job.message, job.error)
  assert.deepEqual(writeData(claim), [{ status: 'PROCESSING' }])
  assert.deepEqual(writeData(update), [{ status: 'READY' }])
})

it('keeps the previously applied repair and its settings when a custom rerun omits outputs', async (t) => {
  const track = { ...rawTrack, repairedStorageKey: 'repaired/FIXED_input.flac' }
  const previousConfig = { isApplied: true, settings: { mode: 'AUTO', customSettings: {} } }
  const update = mockStudioPersistence(t, sessionWith({
    status: 'REPAIRED', tracks: [track], repairConfig: previousConfig,
  }))
  mockDatabase(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  mockStudioJobTransactions(t)
  mockWorker(t, '--repair-stdin', async () => Response.json({ sessionHealth: { health_score: 94 } }))
  const pending = disallowDatabaseWrite(t, prisma.repairConfig, 'upsert')
  const publish = disallowDatabaseWrite(t, prisma.track, 'update')
  const debit = t.mock.method(WalletService, 'debitToken', async () => assert.fail('repeat repair was billed'))

  const queued = await SessionService.repairSession(sessionId, userId, 'CUSTOM', {
    [track.id]: { gainStaging: true },
  })
  await SessionService.waitForSessionJob(sessionId)
  const job = await SessionService.getSessionJobStatus(sessionId, userId)
  assert.equal(queued.tokensCharged, 0)
  assert.equal(job.jobId, queued.jobId)
  assert.equal(job.status, 'FAILED')
  assert.equal(job.refunded, false)
  assert.deepEqual(writeData(update), [{ status: 'REPAIRED' }])
  const saved = await prisma.session.findUnique({ where: { id: sessionId } })
  assert.equal(saved.tracks[0].repairedStorageKey, track.repairedStorageKey)
  assert.deepEqual(saved.repairConfig, previousConfig)
  assert.equal(pending.mock.callCount(), 0)
  assert.equal(publish.mock.callCount(), 0)
  assert.equal(debit.mock.callCount(), 0)
})

it('rejects foreign, repeated, or unusable outputs before publishing any repair', async (t) => {
  const lead = { trackId: rawTrack.id, repairedStorageKey: 'repaired/lead.flac' }
  const room = { trackId: 'room', repairedStorageKey: 'repaired/room.flac' }
  for (const [name, result] of [
    ['foreign track', [lead, { ...room, trackId: 'other-session' }]],
    ['duplicate track', [lead, { ...room, trackId: lead.trackId }]],
    ['missing master', [lead, { ...room, repairedStorageKey: null }]],
    ['blank master key', [lead, { ...room, repairedStorageKey: '  ' }]],
    ['shared master', [lead, { ...room, repairedStorageKey: lead.repairedStorageKey }]],
  ]) {
    await t.test(name, async (test) => {
      mockStudioPersistence(test, sessionWith({ tracks: [rawTrack, { ...rawTrack, id: room.trackId }] }))
      mockDatabase(test, prisma.session, 'updateMany', async () => ({ count: 1 }))
      mockDatabase(test, prisma.repairConfig, 'upsert', async () => {})
      mockStudioJobTransactions(test)
      const publish = disallowDatabaseWrite(test, prisma.track, 'update')
      mockWorker(test, '--repair-stdin', async () => Response.json({ tracksRepaired: result }))
      test.mock.method(WalletService, 'getWalletDetails', async () => ({ balance: 5 }))
      const debit = test.mock.method(WalletService, 'debitToken', async () => {})
      const refund = test.mock.method(WalletService, 'creditToken', async () => {})

      const queued = await SessionService.repairSession(sessionId, userId)
      await SessionService.waitForSessionJob(sessionId)
      const job = await SessionService.getSessionJobStatus(sessionId, userId)
      assert.equal(job.jobId, queued.jobId)
      assert.equal(job.status, 'FAILED')
      assert.match(job.error, /hasil perbaikan.*tidak valid/i)
      assert.equal(job.refunded, true)
      assert.equal(publish.mock.callCount(), 0)
      assert.equal(debit.mock.callCount(), 1)
      assert.equal(refund.mock.callCount(), 1)
    })
  }
})

it('refunds a repair after persistence fails even when storage cleanup is unavailable', async (t) => {
  const update = mockStudioPersistence(t)
  mockStudioJobTransactions(t)
  mockDatabase(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
  mockWorker(t, '--repair-stdin', async () => Response.json({
    tracksRepaired: [{ trackId: rawTrack.id, repairedStorageKey: 'repaired/FIXED_input.flac' }],
    tracksDiagnostics: [{ trackId: rawTrack.id, healthStatus: 'Clean' }],
    sessionHealth: { health_score: 94 },
  }))
  mockDatabase(t, prisma.repairConfig, 'upsert', async () => {})
  mockDatabase(t, prisma.track, 'update', async () => { throw new Error() })
  const apply = disallowDatabaseWrite(t, prisma.repairConfig, 'update')
  t.mock.method(WalletService, 'getWalletDetails', async () => ({ balance: 10 }))
  const debit = t.mock.method(WalletService, 'debitToken', async () => {})
  const credit = t.mock.method(WalletService, 'creditToken', async () => {})
  const list = t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof ListObjectsV2Command)
    throw new Error('storage unavailable')
  })
  const warn = t.mock.method(console, 'warn', () => {})

  const queued = await SessionService.repairSession(sessionId, userId)
  await SessionService.waitForSessionJob(sessionId)
  const job = await SessionService.getSessionJobStatus(sessionId, userId)
  assert.equal(queued.tokensCharged, 5)
  assert.equal(job.jobId, queued.jobId)
  assert.equal(job.status, 'FAILED')
  assert.equal(job.error, 'Gagal memproses perbaikan audio DSP')
  assert.equal(job.message, job.error)
  assert.equal(job.refunded, true)
  assert.equal(list.mock.callCount(), 1)
  assert.equal(list.mock.calls[0].arguments[0].input.Prefix, `sessions/${sessionId}/repaired/${queued.jobId}/`)
  assert.ok(warn.mock.calls.some(({ arguments: args }) => args.includes('storage unavailable')))
  assert.deepEqual(writeData(update), [{ status: 'READY' }])
  assert.deepEqual(debit.mock.calls.map(({ arguments: [owner, amount, type, , id] }) => [owner, amount, type, id]), [
    [userId, 5, 'DEDUCTION', sessionId],
  ])
  assert.deepEqual(credit.mock.calls.map(({ arguments: [owner, amount, type, , id] }) => [owner, amount, type, id]), [
    [userId, 5, 'REFUND', sessionId],
  ])
  assert.equal(apply.mock.callCount(), 0)
})

it('returns a buffered conversion using the stored extension for an unnamed track', async (t) => {
  const track = { id: 'input', originalStorageKey: 'raw/input.wav', repairedStorageKey: 'repaired/input.aiff' }
  mockDatabase(t, prisma.session, 'findUnique', async () => sessionWith({ status: 'REPAIRED', tracks: [track] }))
  t.mock.method(s3Client, 'send', async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    assert.equal(command.input.Key, track.repairedStorageKey)
    return { ContentLength: 24 }
  })
  const audio = makeWav()
  let convertedPath
  const fetch = mockWorker(t, '--export-stdin', async ({ items }) => {
    assert.equal(items.length, 1)
    const [item] = items
    assert.equal(item.sourceStorageKey, track.repairedStorageKey)
    assert.equal(item.fileName, 'FIXED_track_input.aiff')
    assert.equal(item.targetFormat, 'wav24')
    convertedPath = item.outputPath
    await fs.writeFile(convertedPath, audio)
    return Response.json({ items: [{ outputPath: convertedPath }] })
  })
  const { filename, buffer } = await SessionService.downloadSessionRepairedZip(sessionId, userId, { format: 'wav24' })

  const zip = new AdmZip(buffer)
  assert.equal(filename, 'Polaris_Session_Session_Edges_Repaired.zip')
  assert.deepEqual(zip.getEntries().map(({ entryName }) => entryName), ['FIXED_track_input.wav'])
  assert.deepEqual(zip.readFile('FIXED_track_input.wav'), audio)
  assert.equal(fetch.mock.callCount(), 1)
  await assert.rejects(fs.access(path.dirname(convertedPath)), { code: 'ENOENT' })
})

it('rejects a missing conversion manifest and releases its directory', async (t) => {
  const track = { ...rawTrack, repairedStorageKey: 'repaired/input.flac' }
  mockDatabase(t, prisma.session, 'findUnique', async () => sessionWith({ status: 'REPAIRED', tracks: [track] }))
  t.mock.method(s3Client, 'send', async () => ({ ContentLength: 24 }))
  let outputDirectory
  const fetch = mockWorker(t, '--export-stdin', async ({ items: [item] }) => {
    outputDirectory = path.dirname(item.outputPath)
    await fs.access(outputDirectory)
    return Response.json({})
  })

  await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, userId, { format: 'mp3_320' }), {
    statusCode: 502, message: /hasil konversi.*tidak lengkap/i,
  })
  assert.equal(fetch.mock.callCount(), 1)
  await assert.rejects(fs.access(outputDirectory), { code: 'ENOENT' })
})

it('rejects duplicate paths and missing or empty files in a full-length conversion manifest', async (t) => {
  for (const problem of ['duplicate path', 'missing file', 'empty file', 'directory']) {
    await t.test(problem, async (test) => {
      const tracks = [
        { ...rawTrack, repairedStorageKey: 'repaired/input.flac' },
        { ...rawTrack, id: 'second', fileName: 'second.wav', repairedStorageKey: 'repaired/second.flac' },
      ]
      mockDatabase(test, prisma.session, 'findUnique', async () => sessionWith({ status: 'REPAIRED', tracks }))
      test.mock.method(s3Client, 'send', async () => ({ ContentLength: 24 }))
      let directory
      mockWorker(test, '--export-stdin', async ({ items: [first, second] }) => {
        directory = path.dirname(first.outputPath)
        await fs.writeFile(first.outputPath, Buffer.from('first output'))
        if (problem === 'empty file') await fs.writeFile(second.outputPath, '')
        if (problem === 'directory') await fs.mkdir(second.outputPath)
        return Response.json({ items: [
          { outputPath: first.outputPath },
          { outputPath: problem === 'duplicate path' ? first.outputPath : second.outputPath },
        ] })
      })

      await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, userId, {
        format: 'mp3_320', stream: true,
      }), { statusCode: 502, message: /hasil konversi.*tidak lengkap/i })
      await assert.rejects(fs.access(directory), { code: 'ENOENT' })
    })
  }
})
