import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { BUCKET_NAME, ensureBucketExists, s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'
import { createTestUser } from './helpers/testDb.js'

const sessionId = '44444444-4444-4444-8444-444444444444'

function makeWavBuffer(durationSec = 0.05, sampleRate = 48000, channels = 1) {
  const bytesPerSample = 2
  const blockAlign = channels * bytesPerSample
  const dataSize = Math.floor(durationSec * sampleRate) * blockAlign
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * blockAlign, 28)
  buffer.writeUInt16LE(blockAlign, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataSize, 40)
  return buffer
}

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

async function withMocks(entries, callback) {
  const restores = entries.map(([target, key, implementation]) => replace(target, key, implementation))
  try {
    return await callback()
  } finally {
    restores.reverse().forEach((restore) => restore())
  }
}

describe('direct session upload white-box paths', () => {
  it('rejects empty, oversized, unsupported, malformed ZIP, and corrupt audio input before persistence', async () => {
    let writes = 0
    await withMocks([
      [prisma.session, 'create', async () => { writes++; throw new Error('unexpected session write') }],
      [prisma.track, 'create', async () => { writes++; throw new Error('unexpected track write') }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', null, []), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.uploadDirect('user-1', null, Array.from({ length: 51 }, () => ({}))), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.uploadDirect('user-1', null, [{ originalname: 'notes.txt', mimetype: 'text/plain', buffer: Buffer.from('x') }]), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.uploadDirect('user-1', null, [{ originalname: 'bad.zip', mimetype: 'application/zip', buffer: Buffer.from('not a zip') }]), (err) => err.statusCode === 400)

      const emptyZip = new AdmZip()
      emptyZip.addFile('readme.txt', Buffer.from('no audio'))
      await assert.rejects(SessionService.uploadDirect('user-1', null, [{ originalname: 'empty.zip', buffer: emptyZip.toBuffer() }]), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.uploadDirect('user-1', null, [{ originalname: 'broken.wav', mimetype: 'audio/wav', buffer: Buffer.from('not audio') }]), (err) => err.statusCode === 400)
      assert.equal(writes, 0)
    })
  })

  it('enforces the 50-track limit after expanding a ZIP archive', async () => {
    const oversizedZip = new AdmZip()
    const wav = makeWavBuffer()
    for (let index = 1; index <= 51; index++) {
      oversizedZip.addFile(`stem-${String(index).padStart(2, '0')}.wav`, wav)
    }

    let databaseWrites = 0
    await withMocks([
      [prisma.session, 'create', async () => { databaseWrites++; return { id: sessionId } }],
      [prisma.track, 'create', async () => { databaseWrites++; return {} }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', null, [
        { originalname: '51-stems.zip', mimetype: 'application/zip', buffer: oversizedZip.toBuffer() },
      ]), (err) => err.statusCode === 400 && /Maksimal 50 berkas audio per sesi/.test(err.message))
      assert.equal(databaseWrites, 0)
    })
  })

  it('ingests direct audio and ZIP stems, sanitizes storage keys, and persists measured track/session data', async () => {
    const wav = makeWavBuffer(0.1, 44100, 2)
    const zip = new AdmZip()
    zip.addFile('Snare Top.wav', wav)
    zip.addFile('notes.txt', Buffer.from('ignored'))
    const createdTracks = []
    const puts = []
    const sessionUpdates = []
    const finalSession = { id: sessionId, status: 'READY', tracks: [] }

    await withMocks([
      [prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data })],
      [prisma.session, 'update', async (args) => { sessionUpdates.push(args); return args }],
      [prisma.session, 'findUnique', async () => finalSession],
      [prisma.track, 'create', async ({ data }) => { createdTracks.push(data); return { id: `track-${createdTracks.length}`, ...data } }],
      [s3Client, 'send', async (command) => { puts.push(command.input); return {} }],
    ], async () => {
      const result = await SessionService.uploadDirect('user-1', 'Upload title', [
        { originalname: 'Lead Vocal.wav', mimetype: 'audio/wav', buffer: wav },
        { originalname: 'stems.zip', mimetype: 'application/zip', buffer: zip.toBuffer() },
      ])

      assert.equal(result.session, finalSession)
      assert.equal(createdTracks.length, 2)
      assert.deepEqual(createdTracks.map((track) => track.fileName), ['Lead Vocal.wav', 'Snare Top.wav'])
      assert.ok(createdTracks.every((track) => track.sessionId === sessionId && track.status === 'ANALYZED' && track.isStereo))
      assert.equal(puts.length, 2)
      assert.ok(puts[0].Key.endsWith('Lead_Vocal.wav'))
      assert.ok(puts[1].Key.endsWith('Snare_Top.wav'))
      assert.ok(puts.every((put) => put.ContentType === 'audio/wav'))
      assert.deepEqual(sessionUpdates[0].data, { status: 'READY', sampleRate: 48000, bitDepth: 24 })
    })
  })

  it('rejects a ZIP entry whose audio bytes cannot be parsed without creating database records', async () => {
    const corruptAudioZip = new AdmZip()
    corruptAudioZip.addFile('corrupt.wav', Buffer.from('bad wav'))
    let databaseWrites = 0
    await withMocks([
      [prisma.session, 'create', async () => { databaseWrites++; return { id: sessionId } }],
      [prisma.track, 'create', async () => { databaseWrites++; return {} }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', null, [
        { originalname: 'corrupt.zip', mimetype: 'application/zip', buffer: corruptAudioZip.toBuffer() },
      ]), (err) => err.statusCode === 400 && /rusak|korup/.test(err.message))
      assert.equal(databaseWrites, 0)
    })
  })

  it('rejects parser metadata without a usable duration before persistence', async () => {
    let databaseWrites = 0
    await withMocks([
      [prisma.session, 'create', async () => { databaseWrites++; return { id: sessionId } }],
      [prisma.track, 'create', async () => { databaseWrites++; return {} }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', null, [
        { originalname: 'zero-duration.wav', mimetype: 'audio/wav', buffer: makeWavBuffer(0) },
      ]), (err) => err.statusCode === 400 && /rusak atau korup/.test(err.message))
      assert.equal(databaseWrites, 0)
    })
  })

  it('removes uploaded objects and the incomplete session after a storage failure', async () => {
    const puts = []
    const deletes = []
    const removedSessions = []
    let trackCreates = 0
    await withMocks([
      [prisma.session, 'create', async () => ({ id: sessionId })],
      [prisma.session, 'delete', async (args) => { removedSessions.push(args); return {} }],
      [prisma.track, 'create', async () => { trackCreates++; return {} }],
      [s3Client, 'send', async (command) => {
        if (command.constructor.name === 'PutObjectCommand') {
          puts.push(command.input.Key)
          if (puts.length === 2) throw new Error('synthetic storage outage')
          return {}
        }
        if (command.constructor.name === 'DeleteObjectCommand') {
          deletes.push(command.input.Key)
          return {}
        }
        throw new Error(`unexpected S3 command: ${command.constructor.name}`)
      }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', 'Partial upload', [
        { originalname: 'kick.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
        { originalname: 'snare.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
      ]), /synthetic storage outage/)
      assert.equal(puts.length, 2)
      assert.deepEqual(deletes, puts)
      assert.deepEqual(removedSessions, [{ where: { id: sessionId } }])
      assert.equal(trackCreates, 1)
    })
  })

  it('preserves the original upload error when S3 and database cleanup both fail', async () => {
    const originalError = new Error('original upload outage')
    const deleteAttempts = []
    let sessionDeleteAttempts = 0
    let puts = 0
    await withMocks([
      [prisma.session, 'create', async () => ({ id: sessionId })],
      [prisma.session, 'delete', async () => { sessionDeleteAttempts++; throw new Error('database cleanup failure') }],
      [prisma.track, 'create', async () => ({ id: 'track-1' })],
      [s3Client, 'send', async (command) => {
        if (command.constructor.name === 'PutObjectCommand') {
          puts++
          if (puts === 1) return {}
          throw originalError
        }
        if (command.constructor.name === 'DeleteObjectCommand') {
          deleteAttempts.push(command.input.Key)
          throw new Error('S3 cleanup failure')
        }
        throw new Error(`unexpected S3 command: ${command.constructor.name}`)
      }],
    ], async () => {
      await assert.rejects(SessionService.uploadDirect('user-1', 'Partial upload', [
        { originalname: 'kick.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
        { originalname: 'snare.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
      ]), (error) => error === originalError)
      assert.equal(deleteAttempts.length, 2)
      assert.equal(sessionDeleteAttempts, 1)
    })
  })

  it('removes the real MinIO object and PostgreSQL Session/Tracks after a mid-upload failure', async () => {
    await ensureBucketExists()
    const user = await createTestUser({ name: 'Direct upload cleanup integration' })
    const originalSend = s3Client.send.bind(s3Client)
    const storageError = new Error('injected second-object storage outage')
    const attemptedKeys = []
    let putCount = 0
    const restoreSend = replace(s3Client, 'send', async (command, ...args) => {
      if (command instanceof PutObjectCommand) {
        putCount++
        attemptedKeys.push(command.input.Key)
        if (putCount === 2) throw storageError
      }
      return originalSend(command, ...args)
    })

    try {
      await assert.rejects(SessionService.uploadDirect(user.user.id, 'Live cleanup integration', [
        { originalname: 'integration-kick.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
        { originalname: 'integration-snare.wav', mimetype: 'audio/wav', buffer: makeWavBuffer() },
      ]), (error) => error === storageError)

      assert.equal(putCount, 2)
      assert.equal(attemptedKeys.length, 2)
      const sessionIdFromKey = attemptedKeys[0].split('/')[1]
      assert.ok(sessionIdFromKey)
      assert.equal(await prisma.session.findUnique({ where: { id: sessionIdFromKey } }), null)
      assert.equal(await prisma.track.count({ where: { sessionId: sessionIdFromKey } }), 0)
      await assert.rejects(
        originalSend(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: attemptedKeys[0] })),
        (error) => error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound'
      )
    } finally {
      restoreSend()
      for (const key of attemptedKeys) {
        try {
          await originalSend(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }))
        } catch {
          // Keep this fixture cleanup best effort if the external service is unavailable.
        }
      }
      await prisma.user.delete({ where: { id: user.user.id } })
    }
  })

  it('rejects ZIP bombs (ratio, entry count, declared header size), zip-slip traversal, and reads disk-backed temp files', async () => {
    let writes = 0
    await withMocks([
      [prisma.session, 'create', async () => { writes++; return { id: sessionId } }],
      [prisma.track, 'create', async () => { writes++; return {} }],
    ], async () => {
      // 1. Zip-slip traversal
      const slipZip = new AdmZip()
      slipZip.addFile('escape.wav', makeWavBuffer())
      slipZip.getEntries()[0].entryName = '../escape.wav'
      await assert.rejects(
        SessionService.uploadDirect('user-1', null, [
          { originalname: 'slip.zip', mimetype: 'application/zip', buffer: slipZip.toBuffer() },
        ]),
        (err) => err.statusCode === 400
      )

      // 2. Excess total entries (> 200)
      const manyEntriesZip = new AdmZip()
      for (let i = 0; i < 201; i++) {
        manyEntriesZip.addFile(`doc-${i}.txt`, Buffer.from('x'))
      }
      await assert.rejects(
        SessionService.uploadDirect('user-1', null, [
          { originalname: 'many.zip', mimetype: 'application/zip', buffer: manyEntriesZip.toBuffer() },
        ]),
        (err) => err.statusCode === 400
      )

      // 3. High-ratio ZIP bomb (> 10 MB zero-filled WAV compressed > 20:1)
      const bombZip = new AdmZip()
      bombZip.addFile('bomb.wav', makeWavBuffer(120, 48000, 1)) // ~11.5 MB uncompressed zeros
      await assert.rejects(
        SessionService.uploadDirect('user-1', null, [
          { originalname: 'bomb.zip', mimetype: 'application/zip', buffer: bombZip.toBuffer() },
        ]),
        (err) => err.statusCode === 400
      )

      // 4. Oversized cumulative upload (> 500 MB) rejected via size metadata
      await assert.rejects(
        SessionService.uploadDirect('user-1', null, [
          { originalname: 'a.wav', mimetype: 'audio/wav', size: 300 * 1024 * 1024, buffer: makeWavBuffer() },
          { originalname: 'b.wav', mimetype: 'audio/wav', size: 250 * 1024 * 1024, buffer: makeWavBuffer() },
        ]),
        (err) => err.statusCode === 400
      )
      assert.equal(writes, 0)
    })

    // 5. Disk-backed temp file (`path` without `buffer`) ingests cleanly
    const tempPath = path.join(os.tmpdir(), `polaris-wb-${Date.now()}.wav`)
    await fs.writeFile(tempPath, makeWavBuffer(0.1, 48000, 1))
    const puts = []
    try {
      await withMocks([
        [prisma.session, 'create', async () => ({ id: sessionId, title: 'Disk upload' })],
        [s3Client, 'send', async (cmd) => { puts.push(cmd); return {} }],
        [prisma.track, 'create', async ({ data }) => ({ id: 'trk-disk', ...data })],
        [prisma.session, 'update', async () => ({ id: sessionId, status: 'READY', tracks: [] })],
        [prisma.session, 'findUnique', async () => ({ id: sessionId, status: 'READY', tracks: [] })],
      ], async () => {
        const res = await SessionService.uploadDirect('user-1', 'Disk upload', [
          { originalname: 'disk.wav', mimetype: 'audio/wav', size: (await fs.stat(tempPath)).size, path: tempPath },
        ])
        assert.equal(res.session.id, sessionId)
        assert.equal(puts.length, 1)
      })
    } finally {
      await fs.unlink(tempPath).catch(() => {})
    }
  })
})
