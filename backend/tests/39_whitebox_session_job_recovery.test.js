import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { describe, it } from 'node:test'
import prisma from '../src/config/prisma.js'
import redis from '../src/config/redis.js'
import { SessionService } from '../src/services/sessionService.js'
import { WalletService } from '../src/services/walletService.js'

const sessionId = '99999999-9999-4999-8999-999999999999'
const userId = 'studio-owner'
const jobKey = `studio:job:${sessionId}`
const kick = {
  id: 'kick',
  fileName: 'kick.wav',
  originalStorageKey: 'raw/kick.wav',
  instrumentLabel: 'Kick',
  detectedLabel: 'Drums',
  isStereo: false,
  diagnosticResult: null,
}
const room = {
  id: 'room',
  fileName: 'room.wav',
  originalStorageKey: 'raw/room.wav',
  instrumentLabel: null,
  detectedLabel: 'Ambient',
  isStereo: true,
  diagnosticResult: null,
}

function useDbMethod(t, target, name, implementation) {
  const original = target[name]
  const method = t.mock.fn(implementation)
  target[name] = method
  t.after(() => { target[name] = original })
  return method
}

function studioSession(overrides = {}) {
  return {
    id: sessionId,
    userId,
    title: 'Live drums',
    status: 'READY',
    healthScore: 75,
    estimatedTokens: 5,
    tracks: [kick, room],
    trackPairs: [],
    ...overrides,
  }
}

function mockSession(t, initial, persist = ({ data }) => data) {
  let session = initial
  useDbMethod(t, prisma.session, 'findUnique', async () => session)
  return useDbMethod(t, prisma.session, 'update', async (request) => {
    assert.deepEqual(request.where, { id: sessionId })
    session = { ...session, ...persist(request) }
    return session
  })
}

function mockStudioJobStore(t) {
  const originalStatus = redis.status
  redis.status = 'ready'
  t.after(() => { redis.status = originalStatus })

  let raw = null
  const read = t.mock.method(redis, 'get', async (key) => {
    assert.equal(key, jobKey)
    return raw
  })
  const write = t.mock.method(redis, 'set', async (key, value, expiry, ttl) => {
    assert.equal(key, jobKey)
    assert.equal(expiry, 'EX')
    assert.equal(ttl, 86400)
    raw = value
    return 'OK'
  })
  return { read, write, seed: (value) => { raw = value } }
}

function workerResponse(t, response) {
  for (const [name, value] of Object.entries({
    PYTHON_WORKER_MODE: 'daemon',
    PYTHON_WORKER_URL: 'http://studio-worker.test',
  })) {
    const original = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (original === undefined) delete process.env[name]
      else process.env[name] = original
    })
  }
  return t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://studio-worker.test/run')
    assert.equal(request.method, 'POST')
    return response
  })
}

function persistedStatuses(update) {
  return update.mock.calls.map(({ arguments: [{ data }] }) => data.status)
}

function mockStudioJobTransactions(t) {
  useDbMethod(t, prisma, '$transaction', async (run) => run(prisma))
  useDbMethod(t, prisma.studioJob, 'upsert', async () => {})
  return useDbMethod(t, prisma.studioJob, 'updateMany', async () => ({ count: 1 }))
}

describe('studio job polling and recovery', () => {
  it('returns 404 for a missing session before reading Redis', async (t) => {
    mockSession(t, null)
    const { read } = mockStudioJobStore(t)

    await assert.rejects(SessionService.getSessionJobStatus(sessionId, userId), { statusCode: 404 })
    assert.equal(read.mock.callCount(), 0)
  })

  it('fills in a completed job session only when the cached job omits it', async (t) => {
    const session = studioSession({ status: 'REPAIRED' })
    mockSession(t, session)
    const { seed } = mockStudioJobStore(t)
    const completed = { jobId: 'repair-1', sessionId, status: 'COMPLETED', progress: 100 }
    seed(JSON.stringify(completed))
    assert.deepEqual(await SessionService.getSessionJobStatus(sessionId, userId), { ...completed, session })

    const snapshot = { id: sessionId, status: 'READY', healthScore: 71 }
    seed(JSON.stringify({ ...completed, session: snapshot }))
    assert.deepEqual(await SessionService.getSessionJobStatus(sessionId, userId), { ...completed, session: snapshot })
  })

  for (const [name, sessionStatus, expectedProgress] of [
    ['missing job', 'PROCESSING', 50],
    ['invalid JSON', 'READY', 100],
    ['failed Redis read', 'REPAIRED', 100],
  ]) {
    it(`returns database status when polling encounters ${name}`, async (t) => {
      const session = studioSession({ status: sessionStatus })
      mockSession(t, session)
      const { read, seed } = mockStudioJobStore(t)
      const warn = t.mock.method(console, 'warn', () => {})
      if (name === 'invalid JSON') seed('{')
      if (name === 'failed Redis read') {
        read.mock.mockImplementation(async () => { throw new Error('Redis temporarily unreachable') })
      }

      const { updatedAt, ...status } = await SessionService.getSessionJobStatus(sessionId, userId)
      assert.deepEqual(status, {
        jobId: null,
        sessionId,
        operation: null,
        status: sessionStatus,
        progress: expectedProgress,
        step: sessionStatus,
        session,
      })
      assert.equal(new Date(updatedAt).toISOString(), updatedAt)
      assert.equal(read.mock.callCount(), 1)
      assert.equal(warn.mock.callCount(), name === 'missing job' ? 0 : 1)
    })
  }

  it('preserves repaired status and confirmed pairs when storing classifier confidence', async (t) => {
    const snare = { ...kick, id: 'snare', fileName: 'snare.wav', originalStorageKey: 'raw/snare.wav' }
    const update = mockSession(t, studioSession({ status: 'REPAIRED', tracks: [kick, room, snare] }))
    const claim = useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    mockStudioJobTransactions(t)
    mockStudioJobStore(t)
    const classifiedTracks = [
      {
        trackId: kick.id,
        detectedLabel: 'Other',
        confidenceScore: 0.5,
        needsReview: true,
        error: 'audio unavailable',
      },
      { trackId: room.id, detectedLabel: 'Other', spectralSummary: { confidence: 0.65, centroid: 250 } },
      { trackId: snare.id, detectedLabel: 'Snare' },
    ]
    const detectedPairs = [{ trackAId: kick.id, trackBId: room.id, pairType: 'MIC_PAIR' }]
    const fetch = workerResponse(t, Response.json({ classifiedTracks, detectedPairs }))
    const updateTrack = useDbMethod(t, prisma.track, 'update', async () => {})
    const replaceSuggestions = useDbMethod(t, prisma.trackPair, 'deleteMany', async () => ({ count: 1 }))
    const createSuggestion = useDbMethod(t, prisma.trackPair, 'create', async () => {})

    const queued = await SessionService.classifySession(sessionId)
    assert.equal(queued.status, 'QUEUED')
    assert.equal(queued.session.status, 'PROCESSING')
    await SessionService.waitForSessionJob(sessionId)

    assert.deepEqual(persistedStatuses(claim), ['PROCESSING'])
    assert.deepEqual(persistedStatuses(update), ['REPAIRED'])
    assert.equal(JSON.parse(fetch.mock.calls[0].arguments[1].body).mode, '--classify-stdin')
    assert.deepEqual(updateTrack.mock.calls.map(({ arguments: [call] }) => call), [
      {
        where: { id: 'kick' },
        data: {
          detectedLabel: 'Other',
          instrumentLabel: 'Other',
          waveformPeaksJson: { confidence: 0.5, needsReview: true },
        },
      },
      {
        where: { id: 'room' },
        data: {
          detectedLabel: 'Other',
          instrumentLabel: 'Other',
          waveformPeaksJson: { confidence: 0.65, centroid: 250, needsReview: false },
        },
      },
      {
        where: { id: 'snare' },
        data: {
          detectedLabel: 'Snare',
          instrumentLabel: 'Snare',
          waveformPeaksJson: { confidence: 0.92, needsReview: false },
        },
      },
    ])
    assert.deepEqual(replaceSuggestions.mock.calls[0].arguments[0], { where: { sessionId, isConfirmed: false } })
    assert.deepEqual(createSuggestion.mock.calls[0].arguments[0].data, {
      sessionId, trackAId: 'kick', trackBId: 'room', pairType: 'MIC_PAIR', isConfirmed: false,
    })
    const job = await SessionService.getSessionJobStatus(sessionId, userId)
    assert.equal(job.jobId, queued.jobId)
    assert.equal(job.status, 'COMPLETED')
    assert.deepEqual(job.detectedPairs, detectedPairs)
  })

  it('returns a fallback classification error when saving pair suggestions fails without a message', async (t) => {
    const update = mockSession(t, studioSession())
    const claim = useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    mockStudioJobTransactions(t)
    mockStudioJobStore(t)
    workerResponse(t, Response.json({ classifiedTracks: [], detectedPairs: [] }))
    useDbMethod(t, prisma.trackPair, 'deleteMany', async () => { throw new Error() })

    const queued = await SessionService.classifySession(sessionId, userId)
    await SessionService.waitForSessionJob(sessionId)

    assert.deepEqual(persistedStatuses(claim), ['PROCESSING'])
    assert.deepEqual(persistedStatuses(update), ['READY'])
    const job = await SessionService.getSessionJobStatus(sessionId, userId)
    assert.equal(job.jobId, queued.jobId)
    assert.equal(job.status, 'FAILED')
    assert.equal(job.error, 'Gagal menjalankan klasifikasi AI')
    assert.equal(job.message, job.error)
  })

  it('rescans repaired masters for free and retains repaired track status', async (t) => {
    const tracks = [
      { ...kick, repairedStorageKey: 'repaired/kick.flac' },
      { ...room, repairedStorageKey: 'repaired/room.flac' },
    ]
    const update = mockSession(t, studioSession({ status: 'REPAIRED', tracks }))
    const claim = useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    mockStudioJobTransactions(t)
    mockStudioJobStore(t)
    const diagnostic = {
      trackId: 'kick',
      phaseCorrelation: 0.92,
      hasPolarityInvert: false,
      hasCombFiltering: false,
      hasFakeStereo: false,
      truePeakDbfs: -2.5,
      hasClipping: false,
      crestFactor: 9,
      hasDcOffset: false,
      hasSubRumble: true,
      healthStatus: 'Needs Repair',
      rawMetrics: null,
      recommendations: null,
    }
    const fetch = workerResponse(t, Response.json({
      sessionHealth: { health_score: 82 },
      tracksDiagnostics: [diagnostic],
      pairsDiagnostics: [],
    }))
    const upsert = useDbMethod(t, prisma.diagnosticResult, 'upsert', async () => {})
    const updateTrack = useDbMethod(t, prisma.track, 'update', async () => {})

    const queued = await SessionService.diagnoseSession(sessionId)
    await SessionService.waitForSessionJob(sessionId)

    const { mode, payload } = JSON.parse(fetch.mock.calls[0].arguments[1].body)
    assert.equal(mode, '--diagnose-stdin')
    assert.deepEqual(payload.tracks.map(({ originalStorageKey }) => originalStorageKey), [
      'repaired/kick.flac', 'repaired/room.flac',
    ])
    assert.deepEqual(payload.tracks.map(({ instrumentLabel, isStereo }) => [instrumentLabel, isStereo]), [
      ['Kick', false], ['Ambient', true],
    ])
    const { trackId, ...fields } = diagnostic
    const expectedDiagnostics = { ...fields, rawMetrics: {}, recommendations: [] }
    assert.deepEqual(upsert.mock.calls[0].arguments[0], {
      where: { trackId },
      update: expectedDiagnostics,
      create: { trackId, ...expectedDiagnostics },
    })
    assert.equal(updateTrack.mock.callCount(), 0)
    assert.deepEqual(persistedStatuses(claim), ['PROCESSING'])
    assert.deepEqual(update.mock.calls.map(({ arguments: [{ data }] }) => data), [
      { status: 'REPAIRED', healthScore: 82, estimatedTokens: 5 },
    ])
    const job = await SessionService.getSessionJobStatus(sessionId, userId)
    assert.equal(job.jobId, queued.jobId)
    assert.equal(job.status, 'COMPLETED')
    assert.equal(job.session.healthScore, 82)
    assert.equal(job.sessionHealth.estimated_tokens, 0)
  })

  it('retries an interrupted diagnosis when its first status restoration fails', async (t) => {
    let firstRestore = true
    const update = mockSession(t, studioSession({ status: 'REPAIRED' }), ({ data }) => {
      if (firstRestore) {
        firstRestore = false
        throw new Error('status write unavailable')
      }
      return data
    })
    const claim = useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    const settle = mockStudioJobTransactions(t)
    const { write } = mockStudioJobStore(t)
    write.mock.mockImplementationOnce(async () => { throw new Error('Redis write unavailable') })
    const warn = t.mock.method(console, 'warn', () => {})
    workerResponse(t, Response.json({ error: 'audio could not be decoded' }, { status: 422 }))

    const queued = await SessionService.diagnoseSession(sessionId, userId)
    assert.equal(queued.status, 'QUEUED')
    await assert.rejects(SessionService.waitForSessionJob(sessionId), /status write unavailable/)
    await setImmediate()

    useDbMethod(t, prisma.studioJob, 'findMany', async () => [{
      sessionId, jobId: queued.jobId, operation: 'DIAGNOSE', tokensCharged: 0, previousStatus: 'REPAIRED',
      session: { userId, title: 'Live drums' },
    }])
    await SessionService.recoverInterruptedStudioJobs()
    assert.deepEqual(persistedStatuses(claim), ['PROCESSING'])
    assert.deepEqual(persistedStatuses(update), ['REPAIRED', 'REPAIRED'])
    const [failed, recovered] = settle.mock.calls.map(({ arguments: [call] }) => call)
    assert.equal(failed.data.result.error, 'audio could not be decoded')
    assert.equal(recovered.data.status, 'FAILED')
    assert.match(recovered.data.result.error, /Diagnosis audio terhenti/)
    assert.equal(recovered.where.jobId, queued.jobId)
    assert.ok(recovered.where.leaseUntil.lte instanceof Date)
    assert.deepEqual(warn.mock.calls.map(({ arguments: [, message] }) => message), [
      'Redis write unavailable', 'status write unavailable',
    ])
  })

  it('discards a diagnosis result after another process has recovered its job', async (t) => {
    const update = mockSession(t, studioSession())
    useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    const finish = mockStudioJobTransactions(t)
    finish.mock.mockImplementation(async () => ({ count: 0 }))
    mockStudioJobStore(t)
    workerResponse(t, Response.json({
      sessionHealth: { health_score: 100 },
      tracksDiagnostics: [{ trackId: kick.id, healthStatus: 'Clean' }],
    }))
    const saveTrack = useDbMethod(t, prisma.diagnosticResult, 'upsert', async () => {})

    const queued = await SessionService.diagnoseSession(sessionId, userId)
    await SessionService.waitForSessionJob(sessionId)

    assert.deepEqual(finish.mock.calls[0].arguments[0].where, {
      sessionId, jobId: queued.jobId, status: 'PROCESSING',
    })
    assert.equal(saveTrack.mock.callCount(), 0)
    assert.equal(update.mock.callCount(), 0)
  })

  it('reapplies custom settings without charging and retains the original stems when a preview is unavailable', async (t) => {
    const update = mockSession(t, studioSession({
      status: 'REPAIRED',
      repairConfig: { settings: { mode: 'AUTO' }, isApplied: true },
    }))
    const claim = useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    mockStudioJobTransactions(t)
    mockStudioJobStore(t)
    const wallet = t.mock.method(WalletService, 'getWalletDetails', async () => assert.fail('repeat repair read wallet'))
    const debit = t.mock.method(WalletService, 'debitToken', async () => assert.fail('repeat repair charged tokens'))
    const config = useDbMethod(t, prisma.repairConfig, 'upsert', async () => {})
    const apply = useDbMethod(t, prisma.repairConfig, 'update', async () => {})
    const updateTrack = useDbMethod(t, prisma.track, 'update', async () => {})
    const saveDiagnostics = useDbMethod(t, prisma.diagnosticResult, 'upsert', async () => {})
    const fetch = workerResponse(t, Response.json({
      tracksRepaired: [
        { trackId: 'kick', repairedStorageKey: 'repaired/FIXED_kick.flac', repairedPreviewKey: 'preview/repaired_kick.mp3' },
        { trackId: 'room', repairedStorageKey: 'repaired/FIXED_room.flac', repairedPreviewKey: null },
      ],
      tracksDiagnostics: [
        { trackId: 'kick', healthStatus: 'Clean', hasSubRumble: false },
        { trackId: 'room', healthStatus: 'Warning', hasFakeStereo: true },
      ],
      sessionHealth: { health_score: 91.4 },
    }))
    const settings = { kick: { filterSubRumble: true } }

    const queued = await SessionService.repairSession(sessionId, userId, 'CUSTOM', settings)
    assert.equal(queued.tokensCharged, 0)
    await SessionService.waitForSessionJob(sessionId)

    assert.equal(wallet.mock.callCount(), 0)
    assert.equal(debit.mock.callCount(), 0)
    assert.equal(config.mock.callCount(), 0)
    assert.deepEqual(apply.mock.calls[0].arguments[0], {
      where: { sessionId },
      data: { settings: { mode: 'CUSTOM', customSettings: settings }, isApplied: true },
    })
    const { mode, payload } = JSON.parse(fetch.mock.calls[0].arguments[1].body)
    assert.equal(mode, '--repair-stdin')
    assert.equal(payload.repairMode, 'CUSTOM')
    assert.deepEqual(payload.customSettings, settings)
    assert.deepEqual(payload.tracks.map(({ originalStorageKey, diagnostic }) => [originalStorageKey, diagnostic]), [
      ['raw/kick.wav', {}],
      ['raw/room.wav', {}],
    ])
    assert.deepEqual(updateTrack.mock.calls.map(({ arguments: [call] }) => call), [
      {
        where: { id: 'kick' },
        data: {
          repairedStorageKey: 'repaired/FIXED_kick.flac',
          repairedPreviewKey: 'preview/repaired_kick.mp3',
          status: 'REPAIRED',
        },
      },
      {
        where: { id: 'room' },
        data: { repairedStorageKey: 'repaired/FIXED_room.flac', repairedPreviewKey: null, status: 'REPAIRED' },
      },
    ])
    assert.deepEqual(saveDiagnostics.mock.calls.map(({ arguments: [call] }) => [
      call.where.trackId, call.update.healthStatus, call.update.hasSubRumble, call.update.hasFakeStereo,
    ]), [
      ['kick', 'Clean', false, undefined],
      ['room', 'Warning', undefined, true],
    ])
    assert.deepEqual(claim.mock.calls[0].arguments[0], {
      where: { id: sessionId, status: 'REPAIRED', updatedAt: undefined },
      data: { status: 'PROCESSING' },
    })
    assert.deepEqual(persistedStatuses(update), ['REPAIRED'])
    const job = await SessionService.getSessionJobStatus(sessionId, userId)
    assert.equal(job.jobId, queued.jobId)
    assert.equal(job.status, 'COMPLETED')
    assert.equal(job.session.healthScore, 91.4)
  })

  it('leaves raw tracks usable when the preview worker rejects the request', async (t) => {
    const fetch = workerResponse(t, Response.json({ error: 'source audio is unreadable' }, { status: 422 }))
    const update = useDbMethod(t, prisma.track, 'updateMany', async () => assert.fail('failed previews changed a track'))
    const warn = t.mock.method(console, 'warn', () => {})

    assert.deepEqual(await SessionService.generateRawPreviews(sessionId, [kick]), [])
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(update.mock.callCount(), 0)
    assert.equal(warn.mock.calls[0].arguments[1], 'source audio is unreadable')
  })

  it('restores repaired status after a rejected custom rerun without refunding unspent tokens', async (t) => {
    const update = mockSession(t, studioSession({ status: 'REPAIRED' }))
    useDbMethod(t, prisma.session, 'updateMany', async () => ({ count: 1 }))
    mockStudioJobTransactions(t)
    mockStudioJobStore(t)
    useDbMethod(t, prisma.repairConfig, 'upsert', async () => {})
    const apply = useDbMethod(t, prisma.repairConfig, 'update', async () => assert.fail('rejected repair marked applied'))
    const credit = t.mock.method(WalletService, 'creditToken', async () => assert.fail('repeat repair received a refund'))
    workerResponse(t, Response.json({ error: 'audio invalid' }, { status: 422 }))

    const queued = await SessionService.repairSession(sessionId, userId, 'CUSTOM', { kick: { gainStaging: true } })
    await SessionService.waitForSessionJob(sessionId)

    assert.deepEqual(persistedStatuses(update), ['REPAIRED'])
    assert.equal(apply.mock.callCount(), 0)
    assert.equal(credit.mock.callCount(), 0)
    const job = await SessionService.getSessionJobStatus(sessionId, userId)
    assert.equal(job.jobId, queued.jobId)
    assert.equal(job.status, 'FAILED')
    assert.equal(job.error, 'audio invalid')
    assert.equal(job.refunded, false)
  })

  it('schedules valid raw previews for their own session and skips tracks without a preview key', async (t) => {
    const originalOptIn = process.env.POLARIS_GENERATE_RAW_PREVIEWS
    process.env.POLARIS_GENERATE_RAW_PREVIEWS = 'true'
    t.after(() => {
      if (originalOptIn === undefined) delete process.env.POLARIS_GENERATE_RAW_PREVIEWS
      else process.env.POLARIS_GENERATE_RAW_PREVIEWS = originalOptIn
    })
    const fetch = workerResponse(t, Response.json({
      previews: [{ trackId: 'kick', rawPreviewKey: 'preview/raw_kick.mp3' }, { trackId: 'room', rawPreviewKey: null }],
    }))
    const update = useDbMethod(t, prisma.track, 'updateMany', async () => ({ count: 1 }))

    SessionService.scheduleRawPreviewGeneration(sessionId, [kick, room, { id: 'pending', originalStorageKey: null }])
    assert.equal(fetch.mock.callCount(), 0)
    await setImmediate()

    assert.equal(fetch.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), {
      mode: '--preview-stdin',
      payload: {
        sessionId,
        tracks: [{ id: 'kick', originalStorageKey: 'raw/kick.wav' }, { id: 'room', originalStorageKey: 'raw/room.wav' }],
      },
    })
    assert.deepEqual(update.mock.calls.map(({ arguments: [call] }) => call), [{
      where: { id: 'kick', sessionId }, data: { rawPreviewKey: 'preview/raw_kick.mp3' },
    }])
  })
})
