import assert from 'node:assert/strict'
import { it } from 'node:test'
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'

function mockPrisma(t, model, name, implementation) {
  const original = model[name]
  const method = t.mock.fn(implementation)
  model[name] = method
  t.after(() => { model[name] = original })
  return method
}

function pcmWav(sampleRate) {
  const dataBytes = 960
  const bytes = Buffer.alloc(44 + dataBytes)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(dataBytes, 40)
  return bytes
}

it('keeps every track staged when one WAV has no usable sample rate and finalizes after replacement', async (t) => {
  const id = '85858585-8585-4585-8585-858585858585'
  const userId = 'metadata-bounds-owner'
  const tracks = ['kick', 'snare'].map((name) => ({
    id: name,
    fileName: `${name}.wav`,
    originalStorageKey: `sessions/${id}/staging/${name}.wav`,
    status: 'PENDING',
  }))
  const session = { id, userId, status: 'UPLOADING', tracks }
  const [kickKey, snareKey] = tracks.map((track) => track.originalStorageKey)
  const objects = new Map([[kickKey, pcmWav(48000)], [snareKey, pcmWav(0)]])

  mockPrisma(t, prisma.session, 'findUnique', async () => session)
  const updateStatus = mockPrisma(t, prisma.session, 'updateMany', async ({ where, data }) => {
    assert.deepEqual(where, { id, status: session.status })
    session.status = data.status
    return { count: 1 }
  })
  const markReady = mockPrisma(t, prisma.session, 'update', async ({ data }) => Object.assign(session, data))
  const promote = mockPrisma(t, prisma.track, 'update', async ({ where, data }) =>
    Object.assign(tracks.find((track) => track.id === where.id), data))
  const preview = t.mock.method(SessionService, 'scheduleRawPreviewGeneration', () => {})
  const send = t.mock.method(s3Client, 'send', async (command) => {
    const { Key } = command.input
    if (command instanceof HeadObjectCommand) return { ContentLength: objects.get(Key).length }
    if (command instanceof GetObjectCommand) return { Body: objects.get(Key) }
    if (command instanceof CopyObjectCommand) return {}
    if (command instanceof DeleteObjectCommand) return {}
    assert.fail(`Unexpected storage command: ${command.constructor.name}`)
  })
  const storageCalls = (type) => send.mock.calls.filter(({ arguments: [command] }) => command instanceof type)

  await assert.rejects(SessionService.completeUpload(id, userId), {
    statusCode: 400,
    message: 'Berkas audio "snare.wav" tidak valid atau rusak',
  })
  assert.equal(session.status, 'UPLOADING')
  assert.deepEqual(storageCalls(GetObjectCommand).map(({ arguments: [command] }) => command.input.Key).sort(), [kickKey, snareKey])
  assert.equal(storageCalls(CopyObjectCommand).length, 0)
  assert.equal(storageCalls(DeleteObjectCommand).length, 0)
  assert.equal(promote.mock.callCount(), 0)
  assert.equal(markReady.mock.callCount(), 0)
  assert.equal(preview.mock.callCount(), 0)

  objects.set(snareKey, pcmWav(48000))
  assert.deepEqual(await SessionService.completeUpload(id, userId), { session })
  assert.equal(session.status, 'READY')
  assert.equal(session.sampleRate, 48000)
  assert.equal(session.bitDepth, 16)
  assert.equal(promote.mock.callCount(), 2)
  assert.ok(tracks.every((track) => track.status === 'ANALYZED' && track.durationSec === 0.01))
  assert.ok(tracks.every((track) => track.originalStorageKey.startsWith(`sessions/${id}/raw/`)))
  assert.equal(storageCalls(CopyObjectCommand).length, 2)
  assert.deepEqual(storageCalls(DeleteObjectCommand).map(({ arguments: [command] }) => command.input.Key).sort(), [kickKey, snareKey])
  assert.deepEqual(updateStatus.mock.calls.map(({ arguments: [{ data }] }) => data.status), ['PROCESSING', 'UPLOADING', 'PROCESSING'])
  assert.deepEqual(preview.mock.calls.map(({ arguments: args }) => args), [[id, tracks]])
})
