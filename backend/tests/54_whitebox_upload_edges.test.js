import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { describe, it } from 'node:test'
import { createDiskUploadMiddleware, UPLOAD_TEMP_DIR } from '../src/middlewares/upload.js'

function multipartRequest(contents) {
  const boundary = 'polaris-upload-test'
  const parts = contents.map((content, index) => Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="stem-${index}.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    Buffer.from(content),
    Buffer.from('\r\n'),
  ]))
  const body = Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)])
  return Object.assign(Readable.from([body], { objectMode: false }), {
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
    },
  })
}

async function runUpload(req, options) {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    responses: [],
    nextCalls: 0,
    status(code) { this.statusCode = code; return this },
  })
  await new Promise((resolve) => {
    res.json = (body) => { res.responses.push(body); resolve() }
    const upload = createDiskUploadMiddleware(options)
    upload(req, res, () => { res.nextCalls++; resolve() })
  })
  return res
}

function assertRejected(res, message) {
  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.responses, [{ error: message }])
  assert.equal(res.nextCalls, 0)
}

describe('disk upload middleware safety checks', () => {
  it('rejects an oversized declared multipart body before attaching cleanup or opening a file', async (t) => {
    const req = multipartRequest(['stems'])
    const maxTotalSizeBytes = 5
    req.headers['content-length'] = String(maxTotalSizeBytes + 4 * 1024 * 1024 + 1)
    const openFile = t.mock.method(fsSync, 'createWriteStream')

    const res = await runUpload(req, { maxTotalSizeBytes, totalSizeErrorMessage: 'Upload total exceeded' })

    assertRejected(res, 'Upload total exceeded')
    assert.equal(openFile.mock.callCount(), 0)
    assert.equal(res.listenerCount('finish'), 0)
    assert.equal(res.listenerCount('close'), 0)
  })

  it('accepts files totaling exactly the byte limit and removes them once when the response closes', async (t) => {
    const req = multipartRequest(['abc', 'de'])
    const createWriteStream = fsSync.createWriteStream
    const openedPaths = []
    t.mock.method(fsSync, 'createWriteStream', (filename) => {
      openedPaths.push(filename)
      return createWriteStream(filename)
    })
    t.after(async () => {
      await Promise.all(openedPaths.map((filename) => fs.rm(filename, { force: true })))
    })

    const res = await runUpload(req, { maxTotalSizeBytes: 5 })

    assert.equal(res.nextCalls, 1)
    assert.deepEqual(res.responses, [])
    assert.deepEqual(req.files.map(({ size }) => size), [3, 2])
    assert.deepEqual(await Promise.all(req.files.map((file) => fs.readFile(file.path, 'utf8'))), ['abc', 'de'])

    const unlink = t.mock.method(fs, 'unlink')
    res.emit('close')
    res.emit('finish')
    await Promise.all(unlink.mock.calls.map(({ result }) => result))
    assert.deepEqual(unlink.mock.calls.map(({ arguments: [filename] }) => filename).sort(), openedPaths.sort())
    for (const filename of openedPaths) {
      await assert.rejects(fs.access(filename), { code: 'ENOENT' })
    }
  })

  it('reports a temp directory creation error without trying to open an output stream', async (t) => {
    const makeDirectory = t.mock.method(fsSync, 'mkdirSync', () => {
      throw Object.assign(new Error('Upload storage is unavailable'), { code: 'EACCES' })
    })
    const openFile = t.mock.method(fsSync, 'createWriteStream')

    const res = await runUpload(multipartRequest(['stem']), {})

    assertRejected(res, 'Upload storage is unavailable')
    assert.deepEqual(makeDirectory.mock.calls[0].arguments, [UPLOAD_TEMP_DIR, { recursive: true }])
    assert.equal(openFile.mock.callCount(), 0)
  })

  it('preserves the file size rejection when a disk write also fails and cleans the partial file', async (t) => {
    const diskFailure = Object.assign(new Error('Upload disk is full'), { code: 'ENOSPC' })
    const output = new Writable({ write(_chunk, _encoding, done) { done(diskFailure) } })
    const unlink = t.mock.method(fs, 'unlink')
    let partialPath
    t.mock.method(fsSync, 'createWriteStream', (filename) => {
      partialPath = filename
      fsSync.writeFileSync(filename, 'partial data')
      return output
    })
    t.after(async () => {
      if (partialPath) await fs.rm(partialPath, { force: true })
    })

    const req = multipartRequest(['oversized stem'])
    const res = await runUpload(req, { maxFileSizeBytes: 5, fileSizeErrorMessage: 'Stem too large' })

    // Late output notifications must not report a second storage result after the error.
    const cleanupCalls = unlink.mock.callCount()
    output.emit('error', diskFailure)
    output.emit('finish')
    assertRejected(res, 'Stem too large')
    assert.equal(unlink.mock.callCount(), cleanupCalls)
    assert.equal(output.destroyed, true)
    assert.deepEqual(req.files, [])
    assert.ok(partialPath)
    await assert.rejects(fs.access(partialPath), { code: 'ENOENT' })
  })

  for (const { name, code, firstRemoval } of [
    {
      name: 'retries cleanup after a transient disk error',
      code: 'EIO',
      async firstRemoval() {
        throw Object.assign(new Error('Temporary disk error'), { code: 'EIO' })
      },
    },
    {
      name: 'preserves the file count rejection when cleanup finds the previous file already gone',
      code: 'ENOENT',
      async firstRemoval(unlink, filename) {
        // Simulate another cleanup removing the file after Multer records it.
        await unlink(filename)
        return unlink(filename)
      },
    },
  ]) {
    it(name, async (t) => {
      const createWriteStream = fsSync.createWriteStream
      const unlink = fs.unlink
      let savedPath
      t.mock.method(fsSync, 'createWriteStream', (filename) => {
        savedPath = filename
        return createWriteStream(filename)
      })
      const remove = t.mock.method(fs, 'unlink')
      remove.mock.mockImplementationOnce((filename) => firstRemoval(unlink, filename))
      t.after(async () => {
        if (savedPath) await fs.rm(savedPath, { force: true })
      })

      const res = await runUpload(multipartRequest(['first', 'second']), {
        maxFiles: 1,
        fileCountErrorMessage: 'Too many stems',
      })

      assertRejected(res, 'Too many stems')
      assert.ok(savedPath)
      assert.deepEqual(remove.mock.calls.map(({ arguments: [filename] }) => filename), [savedPath, savedPath])
      await assert.rejects(remove.mock.calls[0].result, { code })
      await assert.rejects(fs.access(savedPath), { code: 'ENOENT' })
    })
  }

  for (const { label, limits, message } of [
    { label: 'file count', limits: { maxFiles: 1, fileCountErrorMessage: 'Too many stems' }, message: 'Too many stems' },
    { label: 'cumulative size', limits: { maxTotalSizeBytes: 4, totalSizeErrorMessage: 'Upload total exceeded' }, message: 'Upload total exceeded' },
  ]) {
    it(`rechecks ${label} and removes files provided by upstream middleware`, async (t) => {
      const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-upload-test-'))
      t.after(() => fs.rm(fixtureDir, { recursive: true, force: true }))
      const files = await Promise.all([2, 3].map(async (size, index) => {
        const filename = path.join(fixtureDir, `stem-${index}.wav`)
        await fs.writeFile(filename, Buffer.alloc(size))
        return { path: filename, size }
      }))
      const req = { headers: {}, files }

      const res = await runUpload(req, limits)

      assertRejected(res, message)
      assert.deepEqual(await fs.readdir(fixtureDir), [])
    })
  }
})
