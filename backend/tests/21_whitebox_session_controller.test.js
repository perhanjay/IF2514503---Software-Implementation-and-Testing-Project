import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SessionController } from '../src/controllers/sessionController.js'
import { SessionService } from '../src/services/sessionService.js'

const sessionId = '11111111-1111-4111-8111-111111111111'
const trackAId = '22222222-2222-4222-8222-222222222222'
const trackBId = '33333333-3333-4333-8333-333333333333'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

function response() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return body },
    setHeader(name, value) { this.headers[name] = value },
    send(body) { this.body = body; return body },
  })
}

function req({ id = sessionId, userId = 'user-1', role = 'AUDIO_ENGINEER', body = {}, params = {}, files = undefined } = {}) {
  return { params: { id, ...params }, user: { id: userId, role }, body, files }
}

async function withService(methods, callback) {
  const restores = Object.entries(methods).map(([name, implementation]) => replace(SessionService, name, implementation))
  const originalConsoleError = console.error
  console.error = () => {}
  try {
    return await callback()
  } finally {
    restores.reverse().forEach((restore) => restore())
    console.error = originalConsoleError
  }
}

describe('session controller white-box branches', () => {
  it('rejects absent pairing and custom repair bodies before calling the service', async () => {
    const request = req()
    delete request.body

    await withService({
      createTrackPair: async () => assert.fail('Pairing requires a request body'),
      repairSession: async () => assert.fail('Custom repair requires a request body'),
    }, async () => {
      const pair = response()
      await SessionController.createPair(request, pair)
      assert.equal(pair.statusCode, 400)
      assert.deepEqual(pair.body, { error: 'ID kedua trek wajib ditentukan untuk berpasangan' })

      const repair = response()
      await SessionController.repairCustom(request, repair)
      assert.equal(repair.statusCode, 400)
      assert.deepEqual(repair.body, { error: 'Konfigurasi perbaikan kustom (customSettings) wajib disertakan' })
    })
  })

  it('uses the session list fallback message when the service error has no message', async () => {
    await withService({ getUserSessions: async () => { throw new Error() } }, async () => {
      const res = response()
      await SessionController.listSessions(req(), res)
      assert.equal(res.statusCode, 500)
      assert.deepEqual(res.body, { error: 'Gagal memuat daftar sesi' })
    })
  })

  it('covers upload initialization validation, success, and service failures', async () => {
    await withService({ initSession: async (...args) => ({ args }) }, async () => {
      const missing = response()
      await SessionController.initUpload(req({ body: { title: 'x' } }), missing)
      assert.equal(missing.statusCode, 400)

      const success = response()
      await SessionController.initUpload(req({ body: { title: 'Mix', files: [{ name: 'kick.wav' }] } }), success)
      assert.equal(success.statusCode, 201)
      assert.equal(success.body.args[0], 'user-1')

      await withService({ initSession: async () => { throw Object.assign(new Error('Format tidak valid'), { statusCode: 400 }) } }, async () => {
        const bad = response()
        await SessionController.initUpload(req({ body: { files: [{ name: 'bad.zip', size: 10 }] } }), bad)
        assert.equal(bad.statusCode, 400)
        assert.equal(bad.body.error, 'Format tidak valid')
      })

      await withService({ initSession: async () => { throw new Error('storage failed') } }, async () => {
        const failed = response()
        await SessionController.initUpload(req({ body: { files: ['file'] } }), failed)
        assert.equal(failed.statusCode, 500)
      })
    })
  })

  it('covers completeUpload success and client/server error mapping', async () => {
    await withService({ completeUpload: async (id, userId) => ({ session: { id, userId, status: 'READY' } }) }, async () => {
      const ok = response()
      await SessionController.completeUpload(req(), ok)
      assert.equal(ok.statusCode, 200)
      assert.equal(ok.body.session.status, 'READY')
    })

    for (const [errObj, expectedStatus] of [
      [Object.assign(new Error('Belum selesai'), { statusCode: 400 }), 400],
      [Object.assign(new Error('Bukan pemilik'), { statusCode: 403 }), 403],
      [Object.assign(new Error('Sesi tidak ditemukan'), { statusCode: 404 }), 404],
      [Object.assign(new Error('Sedang diproses'), { statusCode: 409 }), 409],
      [new Error('S3 crash'), 500],
    ]) {
      await withService({ completeUpload: async () => { throw errObj } }, async () => {
        const res = response()
        await SessionController.completeUpload(req(), res)
        assert.equal(res.statusCode, expectedStatus)
      })
    }
  })

  it('maps direct-upload validation, ZIP parse, client, and server errors', async () => {
    const empty = response()
    await SessionController.uploadDirect(req({ files: [] }), empty)
    assert.equal(empty.statusCode, 400)

    await withService({ uploadDirect: async (_user, _title, files) => ({ count: files.length }) }, async () => {
      const success = response()
      await SessionController.uploadDirect(req({ files: ['a.wav'] }), success)
      assert.equal(success.statusCode, 201)
      assert.equal(success.body.count, 1)
    })

    for (const [error, status, message] of [
      [new Error('ADM-ZIP: empty archive'), 400, 'Arsip ZIP tidak memuat berkas audio yang didukung'],
      [new Error('File tidak didukung'), 400, 'File tidak didukung'],
      [Object.assign(new Error('quota'), { statusCode: 413 }), 413, 'quota'],
      [new Error('unexpected failure'), 500, 'unexpected failure'],
    ]) {
      await withService({ uploadDirect: async () => { throw error } }, async () => {
        const failed = response()
        await SessionController.uploadDirect(req({ files: ['invalid'] }), failed)
        assert.equal(failed.statusCode, status)
        assert.equal(failed.body.error, message)
      })
    }
  })

  it('covers verification, listing, detail, and diagnostics success and error paths', async () => {
    await withService({
      verifySession: async () => ({ aligned: true }),
      getUserSessions: async () => [{ id: sessionId }],
      getSessionDetails: async (_id, _owner, isAdmin) => (isAdmin ? { id: sessionId, admin: true } : null),
      getSessionDiagnostics: async (_id, _owner, isAdmin) => ({ isAdmin }),
    }, async () => {
      const verified = response()
      await SessionController.verifySession(req(), verified)
      assert.equal(verified.body.aligned, true)

      const listed = response()
      await SessionController.listSessions(req(), listed)
      assert.equal(listed.body.sessions.length, 1)

      const admin = response()
      await SessionController.getDetails(req({ role: 'ADMIN' }), admin)
      assert.equal(admin.body.session.admin, true)
      const notFound = response()
      await SessionController.getDetails(req(), notFound)
      assert.equal(notFound.statusCode, 404)

      const diagnostics = response()
      await SessionController.getDiagnostics(req({ role: 'ADMIN' }), diagnostics)
      assert.equal(diagnostics.body.isAdmin, true)
    })

    await withService({
      verifySession: async () => { throw Object.assign(new Error('Akses ditolak'), { statusCode: 403 }) },
      getUserSessions: async () => { throw new Error('db') },
      getSessionDetails: async () => { throw new Error('db') },
      getSessionDiagnostics: async () => { throw new Error('Sesi tidak ditemukan') },
    }, async () => {
      const verify = response()
      await SessionController.verifySession(req(), verify)
      assert.equal(verify.statusCode, 403)
      const list = response()
      await SessionController.listSessions(req(), list)
      assert.equal(list.statusCode, 500)
      const details = response()
      await SessionController.getDetails(req(), details)
      assert.equal(details.statusCode, 500)
      const diagnostics = response()
      await SessionController.getDiagnostics(req(), diagnostics)
      assert.equal(diagnostics.statusCode, 404)
    })
  })

  it('covers classification, labels, pairing validation, and pair deletion', async () => {
    const invalidClassification = response()
    await SessionController.classifySession(req({ id: 'bad-id' }), invalidClassification)
    assert.equal(invalidClassification.statusCode, 404)

    await withService({
      classifySession: async () => ({ labels: 2 }),
      getSessionJobStatus: async (_id, _user, isAdmin) => ({ status: 'PROCESSING', progress: 40, isAdmin }),
      updateTrackLabel: async (...args) => ({ args }),
      createTrackPair: async (...args) => ({ args }),
      deleteTrackPair: async () => undefined,
    }, async () => {
      const classified = response()
      await SessionController.classifySession(req(), classified)
      assert.equal(classified.statusCode, 202)
      assert.equal(classified.body.labels, 2)

      const badJobId = response()
      await SessionController.getJobStatus(req({ id: 'bad-id' }), badJobId)
      assert.equal(badJobId.statusCode, 404)

      const jobStatus = response()
      await SessionController.getJobStatus(req({ role: 'ADMIN' }), jobStatus)
      assert.equal(jobStatus.statusCode, 200)
      assert.equal(jobStatus.body.status, 'PROCESSING')
      assert.equal(jobStatus.body.isAdmin, true)

      const unlabeled = response()
      await SessionController.updateTrackLabel(req({ params: { trackId: trackAId } }), unlabeled)
      assert.equal(unlabeled.statusCode, 400)
      const labeled = response()
      await SessionController.updateTrackLabel(req({ params: { trackId: trackAId }, body: { label: 'Bass' } }), labeled)
      assert.equal(labeled.body.track.args[1], 'Bass')

      for (const body of [
        {},
        { trackAId, trackBId: trackAId },
        { trackAId, trackBId, pairType: 'INVALID' },
        { trackAId: 'bad', trackBId },
      ]) {
        const invalid = response()
        await SessionController.createPair(req({ body }), invalid)
        assert.equal(invalid.statusCode, 400)
      }
      const invalidSessionPair = response()
      await SessionController.createPair(req({ id: 'bad-id', body: { trackAId, trackBId } }), invalidSessionPair)
      assert.equal(invalidSessionPair.statusCode, 404)
      const pair = response()
      await SessionController.createPair(req({ body: { trackAId, trackBId } }), pair)
      assert.equal(pair.statusCode, 201)
      assert.equal(pair.body.pair.args[3], 'MIC_PAIR')

      const invalidDelete = response()
      await SessionController.deletePair(req({ params: { pairId: 'not-a-uuid' } }), invalidDelete)
      assert.equal(invalidDelete.statusCode, 404)
      const invalidSessionDelete = response()
      await SessionController.deletePair(req({ id: 'bad-id', params: { pairId: trackAId } }), invalidSessionDelete)
      assert.equal(invalidSessionDelete.statusCode, 404)
      const deleted = response()
      await SessionController.deletePair(req({ params: { pairId: trackAId } }), deleted)
      assert.match(deleted.body.message, /unpaired/)
    })
  })

  it('covers classification transitions, title/delete, and repair validation', async () => {
    await withService({
      finalizeClassification: async () => ({ status: 'READY' }),
      diagnoseSession: async () => ({ score: 90 }),
      updateSessionTitle: async (_id, _user, title) => ({ title }),
      deleteSession: async () => undefined,
      repairSession: async (_id, _user, mode, settings) => ({ mode, settings }),
    }, async () => {
      const finalized = response()
      await SessionController.finalizeClassification(req(), finalized)
      assert.equal(finalized.body.session.status, 'READY')

      const invalidDiagnosis = response()
      await SessionController.diagnoseSession(req({ id: 'bad' }), invalidDiagnosis)
      assert.equal(invalidDiagnosis.statusCode, 404)
      const diagnosed = response()
      await SessionController.diagnoseSession(req(), diagnosed)
      assert.equal(diagnosed.statusCode, 202)
      assert.equal(diagnosed.body.score, 90)

      const blankTitle = response()
      await SessionController.updateTitle(req({ body: { title: '   ' } }), blankTitle)
      assert.equal(blankTitle.statusCode, 400)
      const title = response()
      await SessionController.updateTitle(req({ body: { title: 'New name' } }), title)
      assert.equal(title.body.session.title, 'New name')

      const removed = response()
      await SessionController.deleteSession(req(), removed)
      assert.match(removed.body.message, /dihapus/)

      for (const customSettings of [undefined, [], {}, 'bad']) {
        const invalid = response()
        await SessionController.repairCustom(req({ body: { customSettings } }), invalid)
        assert.equal(invalid.statusCode, 400)
      }
      const invalidSession = response()
      await SessionController.repairCustom(req({ id: 'bad', body: { customSettings: { removeDc: true } } }), invalidSession)
      assert.equal(invalidSession.statusCode, 404)
      const custom = response()
      await SessionController.repairCustom(req({ body: { customSettings: { removeDc: true } } }), custom)
      assert.equal(custom.statusCode, 202)
      assert.equal(custom.body.mode, 'CUSTOM')

      await withService({ repairSession: async () => { throw new Error('Akses ditolak') } }, async () => {
        const denied = response()
        await SessionController.repairCustom(req({ body: { customSettings: { removeDc: true } } }), denied)
        assert.equal(denied.statusCode, 403)
      })

      const automatic = response()
      await SessionController.repairAuto(req(), automatic)
      assert.equal(automatic.statusCode, 202)
      assert.equal(automatic.body.mode, 'AUTO')

      await withService({ repairSession: async () => ({ isIdempotent: true, mode: 'AUTO' }) }, async () => {
        const idem = response()
        await SessionController.repairAuto(req(), idem)
        assert.equal(idem.statusCode, 200)
        assert.equal(idem.body.isIdempotent, true)
      })
    })
  })

  it('covers audio and download headers, admin token reporting, and error statuses', async () => {
    const buffer = Buffer.from('audio')
    await withService({
      getSessionAudioSources: async () => ({ tracks: [] }),
      downloadSessionRepairedZip: async () => ({ filename: 'fixed.zip', buffer }),
      generateSessionReportPdf: async (_id, _user, isAdmin) => ({ filename: 'report.pdf', buffer: Buffer.from(String(isAdmin)) }),
    }, async () => {
      const sources = response()
      await SessionController.getAudioSources(req(), sources)
      assert.deepEqual(sources.body, { tracks: [] })

      const zip = response()
      await SessionController.downloadSession(req(), zip)
      assert.equal(zip.headers['Content-Type'], 'application/zip')
      assert.equal(zip.headers['Content-Length'], buffer.length)

      const memberPdf = response()
      await SessionController.downloadReport(req(), memberPdf)
      assert.equal(memberPdf.headers['Content-Type'], 'application/pdf')
      assert.equal(memberPdf.headers['X-Tokens-Charged'], '2')
      const adminPdf = response()
      await SessionController.downloadReport(req({ role: 'ADMIN' }), adminPdf)
      assert.equal(adminPdf.headers['X-Tokens-Charged'], '0')
    })

      await withService({ getSessionAudioSources: async () => { throw Object.assign(new Error('Unggahan belum selesai'), { statusCode: 409 }) } }, async () => {
        const res = response()
        await SessionController.getAudioSources(req(), res)
        assert.equal(res.statusCode, 409)
      })

      await withService({
        getSessionAudioSources: async () => { throw new Error('Akses ditolak') },
      downloadSessionRepairedZip: async () => { throw Object.assign(new Error('belum memiliki hasil'), { statusCode: 422 }) },
      generateSessionReportPdf: async () => { throw new Error('Sesi tidak ditemukan') },
      repairSession: async () => { throw new Error('belum memiliki token yang cukup') },
      finalizeClassification: async () => { throw new Error('Akses ditolak') },
      diagnoseSession: async () => { throw new Error('belum memiliki trek') },
      updateSessionTitle: async () => { throw new Error('Sesi tidak ditemukan') },
      deleteSession: async () => { throw new Error('database error') },
      classifySession: async () => { throw new Error('Akses ditolak') },
      updateTrackLabel: async () => { throw new Error('Label tidak valid') },
      createTrackPair: async () => { throw new Error('Akses ditolak') },
      deleteTrackPair: async () => { throw new Error('Pasangan tidak ditemukan') },
    }, async () => {
      for (const [action, request, expected] of [
        [SessionController.getAudioSources, req(), 403],
        [SessionController.downloadSession, req(), 422],
        [SessionController.downloadReport, req(), 404],
        [SessionController.repairAuto, req(), 400],
        [SessionController.finalizeClassification, req(), 403],
        [SessionController.diagnoseSession, req(), 400],
        [SessionController.updateTitle, req({ body: { title: 'Good title' } }), 404],
        [SessionController.deleteSession, req(), 500],
        [SessionController.classifySession, req(), 403],
        [SessionController.updateTrackLabel, req({ params: { trackId: trackAId }, body: { label: 'Drums' } }), 500],
        [SessionController.createPair, req({ body: { trackAId, trackBId } }), 403],
        [SessionController.deletePair, req({ params: { pairId: trackAId } }), 404],
      ]) {
        const res = response()
        await action.call(SessionController, request, res)
        assert.equal(res.statusCode, expected)
      }
    })
  })

  it('covers remaining service-error classification branches across session endpoints', async () => {
    const cases = [
      ['verifySession', SessionController.verifySession, req(), 'Sesi tidak ditemukan', 400],
      ['classifySession', SessionController.classifySession, req(), 'Sesi tidak ditemukan', 404],
      ['classifySession', SessionController.classifySession, req(), 'belum memiliki trek', 400],
      ['classifySession', SessionController.classifySession, req(), 'unexpected', 500],
      ['updateTrackLabel', SessionController.updateTrackLabel, req({ params: { trackId: trackAId }, body: { label: 'Bass' } }), 'Sesi tidak ditemukan', 404],
      ['updateTrackLabel', SessionController.updateTrackLabel, req({ params: { trackId: trackAId }, body: { label: 'Bass' } }), 'Akses ditolak', 403],
      ['createTrackPair', SessionController.createPair, req({ body: { trackAId, trackBId } }), 'Sesi tidak ditemukan', 404],
      ['createTrackPair', SessionController.createPair, req({ body: { trackAId, trackBId } }), 'bukan bagian dari sesi', 400],
      ['deleteTrackPair', SessionController.deletePair, req({ params: { pairId: trackAId } }), 'Akses ditolak', 403],
      ['deleteTrackPair', SessionController.deletePair, req({ params: { pairId: trackAId } }), 'unexpected', 500],
      ['finalizeClassification', SessionController.finalizeClassification, req(), 'Sesi tidak ditemukan', 404],
      ['finalizeClassification', SessionController.finalizeClassification, req(), 'unexpected', 500],
      ['diagnoseSession', SessionController.diagnoseSession, req(), 'Sesi tidak ditemukan', 404],
      ['diagnoseSession', SessionController.diagnoseSession, req(), 'Akses ditolak', 403],
      ['diagnoseSession', SessionController.diagnoseSession, req(), 'unexpected', 500],
      ['getSessionDiagnostics', SessionController.getDiagnostics, req(), 'Akses ditolak', 403],
      ['getSessionDiagnostics', SessionController.getDiagnostics, req(), 'unexpected', 500],
      ['updateSessionTitle', SessionController.updateTitle, req({ body: { title: 'Valid title' } }), 'unexpected', 400],
      ['deleteSession', SessionController.deleteSession, req(), 'Sesi tidak ditemukan', 404],
      ['repairSession', SessionController.repairAuto, req(), 'Sesi tidak ditemukan', 404],
      ['repairSession', SessionController.repairAuto, req(), 'Akses ditolak', 403],
      ['repairSession', SessionController.repairAuto, req(), 'unexpected', 500],
      ['repairSession', SessionController.repairCustom, req({ body: { customSettings: { removeDc: true } } }), 'Sesi tidak ditemukan', 404],
      ['repairSession', SessionController.repairCustom, req({ body: { customSettings: { removeDc: true } } }), 'unexpected', 500],
      ['getSessionAudioSources', SessionController.getAudioSources, req(), 'Sesi tidak ditemukan', 404],
      ['getSessionAudioSources', SessionController.getAudioSources, req(), 'unexpected', 500],
      ['downloadSessionRepairedZip', SessionController.downloadSession, req(), 'Sesi tidak ditemukan', 404],
      ['downloadSessionRepairedZip', SessionController.downloadSession, req(), 'Akses ditolak', 403],
      ['downloadSessionRepairedZip', SessionController.downloadSession, req(), 'belum melalui proses repair', 400],
      ['downloadSessionRepairedZip', SessionController.downloadSession, req(), 'unexpected', 500],
      ['generateSessionReportPdf', SessionController.downloadReport, req(), 'Akses ditolak', 403],
      ['generateSessionReportPdf', SessionController.downloadReport, req(), 'belum memiliki hasil', 400],
      ['generateSessionReportPdf', SessionController.downloadReport, req(), 'unexpected', 500],
    ]

    for (const [serviceMethod, controllerMethod, request, message, expectedStatus] of cases) {
      await withService({ [serviceMethod]: async () => { throw new Error(message) } }, async () => {
        const res = response()
        await controllerMethod.call(SessionController, request, res)
        assert.equal(res.statusCode, expectedStatus, `${controllerMethod.name} maps "${message}"`)
      })
    }
  })
})
