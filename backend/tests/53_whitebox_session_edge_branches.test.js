import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'

const sessionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const userId = 'session-upload-edge-owner'

function mockPrisma(t, model, method, implementation) {
  const original = model[method]
  const mock = t.mock.fn(implementation)
  model[method] = mock
  t.after(() => { model[method] = original })
  return mock
}

function makeAiff(frameCount) {
  const bytes = Buffer.alloc(54 + frameCount * 2)
  bytes.write('FORM', 0)
  bytes.writeUInt32BE(bytes.length - 8, 4)
  bytes.write('AIFFCOMM', 8)
  bytes.writeUInt32BE(18, 16)
  bytes.writeUInt16BE(1, 20)
  bytes.writeUInt32BE(frameCount, 22)
  bytes.writeUInt16BE(16, 26)
  // AIFF represents 48 kHz as an 80-bit extended-precision sample rate.
  Buffer.from('400ebb80000000000000', 'hex').copy(bytes, 28)
  bytes.write('SSND', 38)
  bytes.writeUInt32BE(8 + frameCount * 2, 42)
  return bytes
}

it('stores an unknown duration for a zero-frame AIFF received through direct upload', async (t) => {
  const bytes = makeAiff(0)
  mockPrisma(t, prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data }))
  let track
  mockPrisma(t, prisma.track, 'create', async ({ data }) => {
    track = { id: 'empty', ...data }
    return track
  })
  mockPrisma(t, prisma.session, 'update', async ({ data }) => ({ id: sessionId, ...data }))
  mockPrisma(t, prisma.session, 'findUnique', async () => ({ id: sessionId, status: 'READY', tracks: [track] }))
  t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
  const send = t.mock.method(s3Client, 'send', async () => ({}))

  const { session } = await SessionService.uploadDirect(userId, 'Empty stem', [
    { originalname: 'empty.aiff', mimetype: 'audio/aiff', buffer: bytes },
  ])

  assert.equal(session.status, 'READY')
  assert.equal(session.tracks.length, 1)
  assert.equal(session.tracks[0].durationSec, null)
  assert.equal(session.tracks[0].status, 'ANALYZED')
  assert.equal(send.mock.callCount(), 1)
  const [command] = send.mock.calls[0].arguments
  assert.ok(command instanceof PutObjectCommand)
  assert.equal(command.input.Key, session.tracks[0].originalStorageKey)
  assert.equal(command.input.ContentLength, bytes.length)
  assert.equal(command.input.Body, bytes)
})

it('preserves the direct upload error and finishes cleanup after independent rollback failures', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-rollback-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const bytes = makeAiff(480)
  const files = []
  for (const originalname of ['kick.aiff', 'snare.aiff']) {
    const filePath = path.join(directory, originalname)
    await fs.writeFile(filePath, bytes)
    files.push({ originalname, path: filePath, size: bytes.length })
  }

  mockPrisma(t, prisma.session, 'create', async ({ data }) => ({ id: sessionId, ...data }))
  const createTrack = mockPrisma(t, prisma.track, 'create', async ({ data }) => data)
  const removeSession = mockPrisma(t, prisma.session, 'delete', async () => {
    throw new Error('database cleanup failed')
  })
  const uploadError = new Error('original object upload failed')
  const uploads = new Map()
  const deleteAttempts = []
  let destroy
  t.mock.method(s3Client, 'send', async (command) => {
    const { Key, Body } = command.input
    if (command instanceof PutObjectCommand) {
      uploads.set(Key, Body)
      if (Key.endsWith('kick.aiff')) {
        const destroyStream = Body.destroy.bind(Body)
        destroy = t.mock.method(Body, 'destroy', () => {
          destroyStream()
          throw new Error('stream cleanup failed')
        })
        throw uploadError
      }
      return {}
    }
    assert.ok(command instanceof DeleteObjectCommand)
    deleteAttempts.push(Key)
    if (Key.endsWith('kick.aiff')) throw new Error('object cleanup failed')
    return {}
  })

  await assert.rejects(SessionService.uploadDirect(userId, 'Interrupted mix', files), (err) => err === uploadError)
  assert.equal(uploads.size, 2)
  assert.deepEqual(deleteAttempts, [...uploads.keys()])
  assert.deepEqual(removeSession.mock.calls.map(({ arguments: args }) => args), [[{ where: { id: sessionId } }]])
  assert.deepEqual(createTrack.mock.calls.map(({ arguments: [{ data }] }) => data.fileName), ['snare.aiff'])
  assert.equal(destroy.mock.callCount(), 1)
  assert.ok([...uploads.values()].every((stream) => stream.destroyed))
  assert.deepEqual(await fs.readdir(directory), [])
})
