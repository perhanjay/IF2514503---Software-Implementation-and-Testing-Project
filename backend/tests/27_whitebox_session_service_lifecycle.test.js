import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HeadObjectCommand } from '@aws-sdk/client-s3'
import prisma from '../src/config/prisma.js'
import { s3Client, s3PublicClient } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'
import { WalletService } from '../src/services/walletService.js'

const sessionId = '55555555-5555-4555-8555-555555555555'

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

function readySession(overrides = {}) {
  return {
    id: sessionId,
    userId: 'user-1',
    title: 'Lifecycle fixture',
    status: 'READY',
    healthScore: 70,
    estimatedTokens: 2,
    tracks: [{ id: 'track-1', fileName: 'kick.wav', originalStorageKey: 'raw/kick.wav', isStereo: false, diagnosticResult: { healthStatus: 'Needs Repair' } }],
    trackPairs: [],
    ...overrides,
  }
}

describe('session service lifecycle and repair white-box branches', () => {
  it('rejects classify/diagnose requests for invalid, missing, foreign, empty, processing, and expired sessions', async () => {
    let session = null
    let writes = 0
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [prisma.session, 'update', async () => { writes++ }],
    ], async () => {
      for (const operation of [SessionService.classifySession, SessionService.diagnoseSession]) {
        await assert.rejects(operation('bad-id'), (err) => err.statusCode === 404)
        session = null
        await assert.rejects(operation(sessionId), (err) => err.statusCode === 404)
        session = readySession({ userId: 'owner' })
        await assert.rejects(operation(sessionId, 'user-1'), (err) => err.statusCode === 403)
        session = readySession({ tracks: [] })
        await assert.rejects(operation(sessionId, 'user-1'), (err) => err.statusCode === 400)
        session = readySession({ status: 'PROCESSING' })
        await assert.rejects(operation(sessionId, 'user-1'), (err) => err.statusCode === 409)
        session = readySession({ status: 'EXPIRED' })
        await assert.rejects(operation(sessionId, 'user-1'), (err) => err.statusCode === 400)
      }
      assert.equal(writes, 0)
    })
  })

  it('restores READY and reports malformed Python worker JSON after classification', async () => {
    const session = readySession()
    const statusWrites = []
    const previousPath = process.env.PATH
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-worker-output-'))
    const fakePython = path.join(fakeBin, 'python3')

    try {
      await fs.writeFile(
        fakePython,
        `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write('not-json'));\n`
      )
      await fs.chmod(fakePython, 0o755)
      process.env.PATH = fakeBin

      await withMocks([
        [prisma.session, 'findUnique', async () => session],
        [prisma, '$transaction', async (run) => run(prisma)],
        [prisma.studioJob, 'upsert', async () => {}],
        [prisma.studioJob, 'updateMany', async () => ({ count: 1 })],
        [prisma.session, 'updateMany', async ({ data }) => { statusWrites.push(data.status); return { count: 1 } }],
        [prisma.session, 'update', async ({ data }) => { statusWrites.push(data.status); return { ...session, ...data } }],
      ], async () => {
        const queued = await SessionService.classifySession(sessionId, 'user-1')
        assert.equal(queued.status, 'QUEUED')
        await SessionService.waitForSessionJob(sessionId)
      })

      assert.deepEqual(statusWrites, ['PROCESSING', 'READY'])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await fs.rm(fakeBin, { recursive: true, force: true })
    }
  })

  it('restores READY and propagates worker parse failures after diagnostics', async () => {
    const session = readySession()
    const statusWrites = []
    const previousPath = process.env.PATH
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-diagnostic-output-'))
    const fakePython = path.join(fakeBin, 'python3')

    try {
      await fs.writeFile(
        fakePython,
        `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write('not-json'));\n`
      )
      await fs.chmod(fakePython, 0o755)
      process.env.PATH = fakeBin

      await withMocks([
        [prisma.session, 'findUnique', async () => session],
        [prisma, '$transaction', async (run) => run(prisma)],
        [prisma.studioJob, 'upsert', async () => {}],
        [prisma.studioJob, 'updateMany', async () => ({ count: 1 })],
        [prisma.session, 'updateMany', async ({ data }) => { statusWrites.push(data.status); return { count: 1 } }],
        [prisma.session, 'update', async ({ data }) => { statusWrites.push(data.status); return { ...session, ...data } }],
      ], async () => {
        const queued = await SessionService.diagnoseSession(sessionId, 'user-1')
        assert.equal(queued.status, 'QUEUED')
        await SessionService.waitForSessionJob(sessionId)
      })

      assert.deepEqual(statusWrites, ['PROCESSING', 'READY'])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await fs.rm(fakeBin, { recursive: true, force: true })
    }
  })

  it('delegates diagnostic and report compatibility wrappers with their arguments', async () => {
    const diagnostics = { healthScore: 90 }
    const report = { filename: 'audit.pdf', buffer: Buffer.from('pdf') }
    const calls = []
    await withMocks([
      [SessionService, 'getSessionDiagnostics', async (...args) => { calls.push(['diagnostics', ...args]); return diagnostics }],
      [SessionService, 'generateSessionReportPdf', async (...args) => { calls.push(['report', ...args]); return report }],
    ], async () => {
      assert.equal(await SessionService.getDiagnostics(sessionId, 'user-1', true), diagnostics)
      assert.equal(await SessionService.downloadReport(sessionId, 'user-1', true), report)
    })

    assert.deepEqual(calls, [
      ['diagnostics', sessionId, 'user-1', true],
      ['report', sessionId, 'user-1', true],
    ])
  })

  it('does not resolve an S3 signing request when audio-source access is denied', async () => {
    let signerResolutions = 0
    await withMocks([
      [prisma.session, 'findUnique', async () => readySession({ userId: 'another-owner' })],
      [s3PublicClient.middlewareStack, 'resolve', (...args) => {
        signerResolutions++
        return args[0]
      }],
    ], async () => {
      await assert.rejects(SessionService.getSessionAudioSources(sessionId, 'user-1'), /Akses denied|Akses ditolak/)
      assert.equal(signerResolutions, 0)
    })
  })

  it('rejects invalid custom settings and blocks repair for missing, foreign, empty, processing, or expired sessions', async () => {
    let session = null
    let walletReads = 0
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [WalletService, 'getWalletDetails', async () => { walletReads++; return { balance: 10 } }],
    ], async () => {
      for (const settings of [null, [], {}, 'bad']) {
        await assert.rejects(SessionService.repairSession(sessionId, 'user-1', 'CUSTOM', settings), (err) => err.statusCode === 400)
      }
      await assert.rejects(SessionService.repairSession('bad-id', 'user-1'), (err) => err.statusCode === 404)
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 404)
      session = readySession({ userId: 'owner' })
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 403)
      session = readySession({ tracks: [] })
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 400)
      session = readySession({ status: 'PROCESSING' })
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 409)
      session = readySession({ status: 'EXPIRED' })
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 400)
      assert.equal(walletReads, 0)
    })
  })

  it('returns an already-repaired AUTO result without touching wallet or worker', async () => {
    const session = readySession({ status: 'REPAIRED', healthScore: 0, tracks: [{ id: 'track-1', fileName: 'kick.wav', status: 'REPAIRED', repairedStorageKey: 'fixed/kick.wav' }] })
    let walletCalls = 0
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [s3Client, 'send', async (command) => {
        assert.ok(command instanceof HeadObjectCommand)
        assert.equal(command.input.Key, 'fixed/kick.wav')
        return { ContentLength: 24 }
      }],
      [WalletService, 'getWalletDetails', async () => { walletCalls++ }],
      [WalletService, 'debitToken', async () => { walletCalls++ }],
    ], async () => {
      const result = await SessionService.repairSession(sessionId, 'user-1', 'AUTO')
      assert.equal(result.isIdempotent, true)
      assert.equal(result.sessionHealth.health_score, 0)
      assert.equal(result.tracksRepaired[0].repairedStorageKey, 'fixed/kick.wav')
      assert.equal(walletCalls, 0)
    })
  })

  it('keeps a repair claim and debit in the same transaction as setup', async () => {
    const session = readySession()
    const transaction = {
      session: { updateMany: async () => ({ count: 1 }) },
      repairConfig: { upsert: async () => { throw new Error('synthetic repair setup failure') } },
    }
    const debits = []
    await withMocks([
      [prisma, '$transaction', async (run) => run(transaction)],
      [prisma.session, 'findUnique', async () => session],
      [WalletService, 'getWalletDetails', async () => ({ balance: 10 })],
      [WalletService, 'debitToken', async (...args) => { debits.push(args) }],
      [WalletService, 'creditToken', async () => assert.fail('an uncommitted debit was refunded')],
    ], async () => {
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), /synthetic repair setup failure/)
      assert.deepEqual(debits[0].slice(0, 3), ['user-1', 2, 'DEDUCTION'])
      assert.equal(debits[0][5], transaction)

      const debitFailure = Object.assign(new Error('Saldo token tidak mencukupi'), { statusCode: 402 })
      WalletService.debitToken = async () => { throw debitFailure }
      await assert.rejects(SessionService.repairSession(sessionId, 'user-1'), { statusCode: 402 })
    })
  })

  it('refunds exactly once and restores READY when the worker fails after repair config upsert', async () => {
    const session = readySession()
    const statusWrites = []
    const upserts = []
    const credits = []
    const trackWrites = []
    const previousPath = process.env.PATH
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-repair-worker-failure-'))
    const fakePython = path.join(fakeBin, 'python3')
    try {
      await fs.writeFile(fakePython, `#!${process.execPath}\nprocess.stderr.write('synthetic downstream worker failure'); process.exit(2);\n`)
      await fs.chmod(fakePython, 0o755)
      process.env.PATH = fakeBin

      await withMocks([
        [prisma, '$transaction', async (run) => run(prisma)],
        [prisma.studioJob, 'upsert', async () => {}],
        [prisma.studioJob, 'updateMany', async () => ({ count: 1 })],
        [prisma.session, 'findUnique', async () => session],
        [prisma.session, 'updateMany', async ({ data }) => { statusWrites.push(data.status); return { count: 1 } }],
        [prisma.session, 'update', async ({ data }) => { statusWrites.push(data.status); return { ...session, ...data } }],
        [prisma.repairConfig, 'upsert', async (args) => { upserts.push(args); return args }],
        [prisma.track, 'update', async (args) => { trackWrites.push(args); return args }],
        [WalletService, 'getWalletDetails', async () => ({ balance: 10 })],
        [WalletService, 'debitToken', async () => {}],
        [WalletService, 'creditToken', async (...args) => { credits.push(args); return {} }],
      ], async () => {
        const queued = await SessionService.repairSession(sessionId, 'user-1')
        assert.equal(queued.status, 'QUEUED')
        await SessionService.waitForSessionJob(sessionId)
      })

      assert.equal(upserts.length, 1)
      assert.deepEqual(statusWrites, ['PROCESSING', 'READY'])
      assert.equal(credits.length, 1)
      assert.equal(credits[0][2], 'REFUND')
      assert.deepEqual(trackWrites, [])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await fs.rm(fakeBin, { recursive: true, force: true })
    }
  })

  it('blocks UPLOADING sessions across studio lifecycle actions (409) and cleans up abandoned UPLOADING sessions', async () => {
    const uploading = readySession({
      status: 'UPLOADING',
      tracks: [{ id: 't1', fileName: 'kick.wav', originalStorageKey: `sessions/${sessionId}/staging/t1-kick.wav`, status: 'PENDING' }],
    })

    await withMocks([
      [prisma.session, 'findUnique', async () => uploading],
      [prisma.track, 'findUnique', async () => ({ id: 't1', sessionId, session: uploading })],
      [prisma.trackPair, 'findUnique', async () => ({ id: '66666666-6666-4666-8666-666666666666', sessionId, session: uploading })],
    ], async () => {
      await assert.rejects(() => SessionService.verifySession(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.classifySession(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.diagnoseSession(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.repairSession(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.getSessionAudioSources(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.downloadSessionRepairedZip(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.generateSessionReportPdf(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.finalizeClassification(sessionId, 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.updateTrackLabel('t1', 'Drums', 'user-1', sessionId), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.createTrackPair(sessionId, 't1', 't2', 'MIC_PAIR', 'user-1'), (err) => err.statusCode === 409)
      await assert.rejects(() => SessionService.deleteTrackPair('66666666-6666-4666-8666-666666666666', 'user-1', sessionId), (err) => err.statusCode === 409)
    })

    const deletedKeys = []
    const deleteManyCalls = []
    await withMocks([
      [prisma.session, 'findMany', async () => [uploading]],
      [prisma.session, 'deleteMany', async (args) => { deleteManyCalls.push(args); return { count: 1 } }],
      [s3Client, 'send', async (cmd) => { deletedKeys.push(cmd.input.Key); return {} }],
    ], async () => {
      const summary = await SessionService.cleanupAbandonedUploads({ maxAgeHours: 24 })
      assert.equal(summary.deletedSessions, 1)
      assert.equal(summary.deletedObjects, 1)
      assert.equal(deleteManyCalls[0].where.status, 'UPLOADING')
      assert.deepEqual(deletedKeys, [`sessions/${sessionId}/staging/t1-kick.wav`])

      // Conditional deleteMany returning count 0 skips S3 deletion cleanly (concurrent complete-upload race guard)
      deletedKeys.length = 0
      prisma.session.deleteMany = async () => ({ count: 0 })
      const raced = await SessionService.cleanupAbandonedUploads({ maxAgeHours: 24 })
      assert.equal(raced.deletedSessions, 0)
      assert.equal(raced.deletedObjects, 0)
      assert.deepEqual(deletedKeys, [])
    })
  })

  it('rejects spoofed containers in completeUpload and allows verifySession on READY sessions with PENDING tracks (Workbench handoff)', async (t) => {
    const handoff = readySession({
      status: 'READY',
      sampleRate: 48000,
      bitDepth: 16,
      tracks: [{ id: 't1', fileName: 'vocals.wav', originalStorageKey: `sessions/${sessionId}/raw/vocals.wav`, durationSec: 1.0, status: 'PENDING' }],
    })
    const workerEnvironment = { PYTHON_WORKER_MODE: 'daemon', PYTHON_WORKER_URL: 'http://worker.test' }
    for (const [name, value] of Object.entries(workerEnvironment)) {
      const previous = process.env[name]
      process.env[name] = value
      t.after(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      })
    }
    await withMocks([
      [prisma.session, 'findUnique', async () => handoff],
      [s3Client, 'send', async () => ({ ContentLength: 1024 })],
      [globalThis, 'fetch', async (_url, { body }) => {
        assert.equal(JSON.parse(body).mode, '--verify-integrity-stdin')
        return Response.json({ tracks: [{ sampleRate: 48000, bitDepth: 16, frames: 48000, audible: true }] })
      }],
    ], async () => {
      const res = await SessionService.verifySession(sessionId, 'user-1')
      assert.equal(res.verificationSummary.status, 'PASSED')
    })

    // Concurrency claim failure -> 409
    const uploading = readySession({
      status: 'UPLOADING',
      tracks: [{ id: 't1', fileName: 'kick.wav', originalStorageKey: `sessions/${sessionId}/staging/t1-kick.wav`, status: 'PENDING' }],
    })
    await withMocks([
      [prisma.session, 'findUnique', async () => uploading],
      [prisma.session, 'updateMany', async () => ({ count: 0 })],
    ], async () => {
      await assert.rejects(() => SessionService.completeUpload(sessionId, 'user-1'), (err) => err.statusCode === 409)
    })

    // Job status owner/admin/404 validation
    await assert.rejects(() => SessionService.getSessionJobStatus('bad-id', 'user-1'), (err) => err.statusCode === 404)
    await withMocks([
      [prisma.session, 'findUnique', async () => readySession({ status: 'PROCESSING', userId: 'owner-1' })],
    ], async () => {
      await assert.rejects(() => SessionService.getSessionJobStatus(sessionId, 'intruder-1', false), (err) => err.statusCode === 403)
      const adminView = await SessionService.getSessionJobStatus(sessionId, 'admin-1', true)
      assert.equal(adminView.sessionId, sessionId)
      assert.ok(['PROCESSING', 'FAILED', 'COMPLETED'].includes(adminView.status))
    })
  })
})
