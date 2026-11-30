import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import AdmZip from 'adm-zip'
import { runWithConcurrency } from '../src/utils/concurrency.js'
import {
  collectZipBuffer,
  createStreamingZip,
  pipeZipStreamToResponse,
  s3BodyToArchiveSource,
} from '../src/utils/zipStream.js'
import { runPythonWorker, WorkerExecutionError } from '../src/services/pythonWorkerClient.js'

describe('Performance Optimizations: Concurrency, Streaming ZIP, & Worker Daemon Client', () => {
  it('runWithConcurrency bounds concurrent execution and preserves result order', async () => {
    let active = 0
    let maxActive = 0
    const inputs = [10, 20, 30, 40, 50, 60]

    const out = await runWithConcurrency(inputs, 3, async (val, idx) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, (6 - idx) * 5))
      active -= 1
      return val * 2
    })

    assert.equal(maxActive <= 3, true)
    assert.equal(maxActive >= 2, true)
    assert.deepEqual(out, [20, 40, 60, 80, 100, 120])
    assert.deepEqual(await runWithConcurrency([], 4, async () => 1), [])
  })

  it('createStreamingZip & collectZipBuffer stream Buffers and Readables into a valid ZIP and run cleanup', async () => {
    let cleaned = false
    const buf = await collectZipBuffer(
      [
        { name: 'a.wav', source: Buffer.from('RIFF-A') },
        { name: 'b.wav', loadSource: async () => Readable.from([Buffer.from('RIFF-B1'), Buffer.from('-B2')]) },
      ],
      {
        onCleanup: async () => {
          cleaned = true
        },
      }
    )

    const zip = new AdmZip(buf)
    const names = zip.getEntries().map((e) => e.entryName).sort()
    assert.deepEqual(names, ['a.wav', 'b.wav'])
    assert.equal(zip.readAsText('a.wav'), 'RIFF-A')
    assert.equal(zip.readAsText('b.wav'), 'RIFF-B1-B2')
    assert.equal(cleaned, true)

    const stream = createStreamingZip([{ name: 'c.txt', source: Buffer.from('hello') }])
    const chunks = []
    const fakeRes = Object.assign(new Readable({ read() {} }), {
      writableEnded: false,
      headersSent: false,
      write(chunk) { chunks.push(chunk); return true },
      end() { this.writableEnded = true; this.emit('finish') },
    })
    await pipeZipStreamToResponse(stream, fakeRes)
    const pipedZip = new AdmZip(Buffer.concat(chunks))
    assert.equal(pipedZip.readAsText('c.txt'), 'hello')

    const fromStream = await s3BodyToArchiveSource(Readable.from([Buffer.from('ok')]))
    assert.equal(typeof fromStream.pipe, 'function')
    const fromTyped = await s3BodyToArchiveSource({ transformToByteArray: async () => new Uint8Array([9, 8]) })
    assert.deepEqual([...fromTyped], [9, 8])
  })

  it('pythonWorkerClient routes requests to configured PYTHON_WORKER_URL daemon and preserves 400 WorkerExecutionError', async () => {
    const received = []
    const server = http.createServer((req, res) => {
      if (req.headers['x-polaris-worker-token'] !== 'test-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        received.push(parsed)
        if (parsed.mode === '--split-stdin') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Audio sepenuhnya hening' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, count: parsed.payload.tracks.length }))
      })
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const prevMode = process.env.PYTHON_WORKER_MODE
    const prevUrl = process.env.PYTHON_WORKER_URL
    const prevToken = process.env.PYTHON_WORKER_TOKEN
    process.env.PYTHON_WORKER_MODE = 'daemon'
    process.env.PYTHON_WORKER_URL = `http://127.0.0.1:${port}`
    process.env.PYTHON_WORKER_TOKEN = 'test-secret'

    try {
      const ok = await runPythonWorker({ tracks: [{ id: '1' }, { id: '2' }] }, '--classify-stdin')
      assert.deepEqual(ok, { ok: true, count: 2 })

      await assert.rejects(
        () => runPythonWorker({ regions: [] }, '--split-stdin'),
        (err) => err instanceof WorkerExecutionError && err.statusCode === 400 && /hening/.test(err.message)
      )
      assert.equal(received.length, 2)
    } finally {
      if (prevMode === undefined) delete process.env.PYTHON_WORKER_MODE
      else process.env.PYTHON_WORKER_MODE = prevMode
      if (prevUrl === undefined) delete process.env.PYTHON_WORKER_URL
      else process.env.PYTHON_WORKER_URL = prevUrl
      if (prevToken === undefined) delete process.env.PYTHON_WORKER_TOKEN
      else process.env.PYTHON_WORKER_TOKEN = prevToken
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
