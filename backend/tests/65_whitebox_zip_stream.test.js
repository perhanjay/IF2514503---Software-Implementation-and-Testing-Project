import assert from 'node:assert/strict'
import { once } from 'node:events'
import { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { it } from 'node:test'
import AdmZip from 'adm-zip'
import { ZipArchive } from 'archiver'
import {
  collectZipBuffer,
  createStreamingZip,
  pipeZipStreamToResponse,
  s3BodyToArchiveSource,
} from '../src/utils/zipStream.js'

function createResponse() {
  const socket = new PassThrough()
  const response = new ServerResponse(new IncomingMessage(socket))
  response.assignSocket(socket)
  response.setHeader('Content-Type', 'application/zip')
  response.setHeader('Content-Disposition', 'attachment; filename="stems.zip"')
  return { response, socket }
}

function deferred() {
  let resolve
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function trackEntryIteration(entries) {
  const finished = deferred()

  function* iterate() {
    try {
      yield* entries
    } finally {
      finished.resolve()
    }
  }

  return { entries: iterate(), finished: finished.promise }
}

it('archives missing and unsupported S3 bodies as empty entries alongside a binary stem', async () => {
  const stem = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0xff])
  const archive = await collectZipBuffer([
    { name: 'missing.wav', loadSource: () => s3BodyToArchiveSource(undefined) },
    { name: 'unsupported.wav', loadSource: () => s3BodyToArchiveSource({}) },
    { name: 'stem.wav', loadSource: () => s3BodyToArchiveSource(stem) },
  ])

  const zip = new AdmZip(archive)
  assert.deepEqual(zip.readFile('missing.wav'), Buffer.alloc(0))
  assert.deepEqual(zip.readFile('unsupported.wav'), Buffer.alloc(0))
  assert.deepEqual(zip.readFile('stem.wav'), Buffer.from(stem))
})

it('preserves the archive validation error and cleans up once when abort throws', async (t) => {
  const abort = ZipArchive.prototype.abort
  const abortMock = t.mock.method(ZipArchive.prototype, 'abort', function () {
    abort.call(this)
    throw new Error('Archiver failed while aborting')
  })
  const cleanup = t.mock.fn()
  const loadNext = t.mock.fn()

  await assert.rejects(collectZipBuffer([
    { name: '', source: Buffer.from('RIFF') },
    { name: 'unvisited.wav', loadSource: loadNext },
  ], { onCleanup: cleanup }), { code: 'ENTRYNAMEREQUIRED' })

  assert.equal(abortMock.mock.callCount(), 1)
  assert.equal(cleanup.mock.callCount(), 1)
  assert.equal(loadNext.mock.callCount(), 0)
})

it('destroys the HTTP response with the stream error after sending ZIP headers', async (t) => {
  const { response, socket } = createResponse()
  const archive = new PassThrough()
  t.after(() => {
    archive.destroy()
    socket.destroy()
  })

  const piping = pipeZipStreamToResponse(archive, response)
  const headersWritten = once(socket, 'data')
  archive.write(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  const [headers] = await headersWritten
  assert.match(headers.toString(), /Content-Type: application\/zip\r\n/i)
  assert.equal(response.headersSent, true)

  const socketError = once(socket, 'error')
  const failure = new Error('Archive source disconnected')
  archive.destroy(failure)

  const [[error]] = await Promise.all([socketError, piping])
  assert.equal(error, failure)
  assert.equal(response.destroyed, true)
  assert.equal(response.writableEnded, false)
})

it('destroys the source stream when the HTTP client disconnects before completion', async (t) => {
  const { response, socket } = createResponse()
  const archive = new PassThrough()
  t.after(() => archive.destroy())

  const piping = pipeZipStreamToResponse(archive, response)
  const archiveClosed = once(archive, 'close')
  socket.destroy()

  await Promise.all([piping, archiveClosed])
  assert.equal(archive.destroyed, true)
  assert.equal(response.writableEnded, false)
})

it('skips the next ZIP source when the client disconnects during an entry', async (t) => {
  const { response, socket } = createResponse()
  const firstBody = new PassThrough()
  const loadNext = t.mock.fn(() => Buffer.from('RIFF'))
  const manifest = trackEntryIteration([
    { name: 'first.wav', source: firstBody },
    { name: 'next.wav', loadSource: loadNext },
  ])
  const cleanup = t.mock.fn()
  const archive = createStreamingZip(manifest.entries, { onCleanup: cleanup })
  t.after(() => {
    socket.destroy()
    archive.destroy()
    firstBody.destroy()
  })

  const piping = pipeZipStreamToResponse(archive, response)
  const outputStarted = once(socket, 'data')
  firstBody.write(Buffer.from('RIFF'))
  await outputStarted
  assert.equal(response.headersSent, true)

  const archiveClosed = once(archive, 'close')
  socket.destroy()
  await Promise.all([piping, archiveClosed])
  firstBody.end(Buffer.from('WAVE'))
  await manifest.finished

  assert.equal(response.writableEnded, false)
  assert.equal(firstBody.readableEnded, true)
  assert.equal(loadNext.mock.callCount(), 0)
  assert.equal(cleanup.mock.callCount(), 1)
})

it('destroys a ZIP source that arrives after the client disconnects', async (t) => {
  const { response, socket } = createResponse()
  const sourceRequested = deferred()
  const storageReply = deferred()
  const body = Readable.from([Buffer.from('RIFF')], { autoDestroy: false })
  const loadNext = t.mock.fn(() => Buffer.from('RIFF'))
  const manifest = trackEntryIteration([
    {
      name: 'pending.wav',
      async loadSource() {
        sourceRequested.resolve()
        return s3BodyToArchiveSource(await storageReply.promise)
      },
    },
    { name: 'next.wav', loadSource: loadNext },
  ])
  const cleanup = t.mock.fn()
  const archive = createStreamingZip(manifest.entries, { onCleanup: cleanup })
  t.after(() => {
    socket.destroy()
    archive.destroy()
    body.destroy()
    storageReply.resolve(body)
  })

  const piping = pipeZipStreamToResponse(archive, response)
  await sourceRequested.promise
  const archiveClosed = once(archive, 'close')
  socket.destroy()
  await Promise.all([piping, archiveClosed])

  const bodyClosed = once(body, 'close')
  storageReply.resolve(body)
  await manifest.finished
  assert.equal(body.destroyed, true)
  await bodyClosed

  assert.equal(response.headersSent, false)
  assert.equal(body.readableEnded, false)
  assert.equal(loadNext.mock.callCount(), 0)
  assert.equal(cleanup.mock.callCount(), 1)
})
