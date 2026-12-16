import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { describe, it } from 'node:test'
import AdmZip from 'adm-zip'
import { WorkbenchController } from '../src/controllers/workbenchController.js'
import { WorkbenchService } from '../src/services/workbenchService.js'

const user = { id: 'workbench-controller-owner' }

function responseRecorder() {
  return {
    statusCode: 200,
    headers: new Map(),
    status(code) { this.statusCode = code; return this },
    setHeader(key, value) { this.headers.set(key, value) },
    removeHeader(key) { this.headers.delete(key) },
    json(body) { this.body = body; return this },
    send(body) { this.body = body; return this },
  }
}

describe('workbench controller input defaults and exports', () => {
  it('forwards requests with omitted bodies using empty options and preserves controller statuses', async (t) => {
    const input = { originalname: 'demo.wav' }
    const options = { jobId: undefined, stemName: undefined, sourceStorageKey: undefined,
      fileName: undefined, regions: undefined, fadeMs: undefined, userId: user.id, file: input }
    for (const [handler, method, req, expectedArgs, status, payload] of [
      ['initUpload', 'initUpload', {}, [user.id, {}], 200, { storageKey: 'staging/demo.wav' }],
      ['separate', 'startSeparation', { file: input }, [user.id, input, {}], 202, { jobId: 'job-1' }],
      ['split', 'splitAudio', { file: input }, [options], 200, { splitId: 'split-1' }],
      ['sendToSession', 'sendJobToSession', { params: { jobId: 'job-1' } },
        ['job-1', user.id, { title: undefined, stemNames: undefined }], 201, { id: 'created-session' }],
    ]) {
      const service = t.mock.method(WorkbenchService, method, async (...args) => {
        assert.deepEqual(args, expectedArgs)
        return payload
      })
      const res = responseRecorder()
      await WorkbenchController[handler]({ ...req, user }, res)
      assert.equal(res.statusCode, status)
      assert.deepEqual(res.body, payload)
      assert.equal(service.mock.callCount(), 1)
    }
  })

  for (const [handler, serviceMethod, parameter] of [
    ['downloadZip', 'downloadJobZip', 'jobId'],
    ['downloadSplitZip', 'downloadSplitZip', 'splitId'],
  ]) {
    it(`returns a buffered archive with download headers from ${handler}`, async (t) => {
      const archive = new AdmZip()
      archive.addFile('audio.wav', Buffer.from('fixture audio'))
      const buffer = archive.toBuffer()
      const service = t.mock.method(WorkbenchService, serviceMethod, async () => ({ filename: 'studio.zip', buffer }))
      const res = responseRecorder()
      await WorkbenchController[handler]({ user, params: { [parameter]: 'stored-id' } }, res)
      assert.deepEqual(service.mock.calls[0].arguments, ['stored-id', user.id, undefined, { stream: true }])
      assert.equal(res.headers.get('Content-Type'), 'application/zip')
      assert.equal(res.headers.get('Content-Disposition'), 'attachment; filename="studio.zip"')
      assert.equal(res.headers.get('Content-Length'), buffer.length)
      assert.equal(new AdmZip(res.body).readAsText('audio.wav'), 'fixture audio')
    })
  }

  it('returns buffered audio with attachment metadata when format parameters are omitted', async (t) => {
    const bytes = Buffer.from('fLaC')
    const attachment = { filename: 'vocals.flac', mimeType: 'audio/flac', buffer: bytes }
    const download = t.mock.method(WorkbenchService, 'downloadJobStem', async () => attachment)
    const exportObject = t.mock.method(WorkbenchService, 'exportStorageObject', async () => attachment)

    const stem = responseRecorder()
    await WorkbenchController.downloadStem({ user, params: { jobId: 'job-1', stemName: 'vocals' } }, stem)
    assert.deepEqual(download.mock.calls[0].arguments, ['job-1', user.id, 'vocals', undefined])
    const asset = responseRecorder()
    await WorkbenchController.exportObject({ user }, asset)
    assert.deepEqual(exportObject.mock.calls[0].arguments, [user.id, {
      storageKey: undefined, format: undefined, sourceTargetFormat: undefined, sourceBitrateKbps: undefined, fileName: undefined,
    }])

    for (const res of [stem, asset]) {
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers.get('Content-Type'), 'audio/flac')
      assert.equal(res.headers.get('Content-Disposition'), 'attachment; filename="vocals.flac"')
      assert.equal(res.headers.get('Content-Length'), bytes.length)
      assert.deepEqual(res.body, bytes)
    }
  })

  it('replaces ZIP headers with a fallback error when the stream fails before writing', async (t) => {
    const previousMode = process.env.NODE_ENV
    process.env.NODE_ENV = 'test'
    t.after(() => {
      if (previousMode === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousMode
    })
    const failure = new Error()
    const stream = new Readable({ read() { this.destroy(failure) } })
    t.mock.method(WorkbenchService, 'downloadJobZip', async () => ({ filename: 'studio.zip', stream }))
    const writes = t.mock.fn((_chunk, _encoding, callback) => callback())
    const log = t.mock.method(console, 'error', () => {})
    const response = Object.assign(new Writable({ write: writes }), responseRecorder(), { headersSent: false })
    t.after(() => response.destroy())

    await WorkbenchController.downloadZip({ user, params: { jobId: 'job-1' }, query: {} }, response)
    assert.equal(response.statusCode, 500)
    assert.deepEqual(response.body, { error: 'Gagal mengunduh arsip ZIP stem' })
    assert.equal(response.headers.has('Content-Type'), false)
    assert.equal(response.headers.has('Content-Disposition'), false)
    assert.equal(writes.mock.callCount(), 0)
    assert.equal(log.mock.calls[0].arguments[1], failure)
  })
})
