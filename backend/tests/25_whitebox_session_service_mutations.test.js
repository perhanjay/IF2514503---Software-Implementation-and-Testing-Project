import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { SessionService } from '../src/services/sessionService.js'

const sessionId = '11111111-1111-4111-8111-111111111111'
const otherSessionId = '22222222-2222-4222-8222-222222222222'
const pairId = '33333333-3333-4333-8333-333333333333'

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

describe('session service mutation white-box branches', () => {
  it('validates and trims session titles before updating owned sessions', async () => {
    let findCalls = 0
    let updateArgs
    await withMocks([
      [prisma.session, 'findFirst', async () => { findCalls++; return null }],
      [prisma.session, 'update', async (args) => { updateArgs = args; return { id: sessionId, title: args.data.title } }],
    ], async () => {
      await assert.rejects(SessionService.updateSessionTitle(sessionId, 'user-1', '   '), /Judul sesi tidak boleh kosong/)
      assert.equal(findCalls, 0)
      await assert.rejects(SessionService.updateSessionTitle(sessionId, 'user-1', 'Name'), /Sesi tidak ditemukan/)
      assert.equal(findCalls, 1)

      prisma.session.findFirst = async () => ({ id: sessionId, userId: 'user-1' })
      assert.deepEqual(await SessionService.updateSessionTitle(sessionId, 'user-1', '  New title  '), { id: sessionId, title: 'New title' })
      assert.deepEqual(updateArgs, { where: { id: sessionId }, data: { title: 'New title' } })
    })
  })

  it('deletes only a session found for the requested owner', async () => {
    const updatedAt = new Date('2026-11-30T00:00:00Z')
    let deleteArgs
    await withMocks([
      [prisma.session, 'findFirst', async () => null],
      [prisma.session, 'delete', async (args) => { deleteArgs = args; return { id: sessionId } }],
    ], async () => {
      await assert.rejects(SessionService.deleteSession(sessionId, 'user-1'), /Sesi tidak ditemukan/)
      prisma.session.findFirst = async () => ({ id: sessionId, userId: 'user-1', status: 'READY', updatedAt })
      assert.deepEqual(await SessionService.deleteSession(sessionId, 'user-1'), { id: sessionId })
      assert.deepEqual(deleteArgs, { where: { id: sessionId, userId: 'user-1', status: 'READY', updatedAt } })
    })
  })

  it('rejects deleting a processing session and a session changed after it was read', async () => {
    let session = { id: sessionId, userId: 'user-1', status: 'PROCESSING' }
    let deleteCalls = 0
    await withMocks([
      [prisma.session, 'findFirst', async () => session],
      [prisma.session, 'delete', async () => {
        deleteCalls++
        throw Object.assign(new Error('Session changed'), { code: 'P2025' })
      }],
    ], async () => {
      await assert.rejects(SessionService.deleteSession(sessionId, 'user-1'), { statusCode: 409 })
      assert.equal(deleteCalls, 0)
      session = { ...session, status: 'READY' }
      await assert.rejects(SessionService.deleteSession(sessionId, 'user-1'), { statusCode: 409 })
      assert.equal(deleteCalls, 1)
    })
  })

  it('checks track existence, session scope, and ownership before changing labels', async () => {
    let updateArgs
    await withMocks([
      [prisma.track, 'findUnique', async () => null],
      [prisma.track, 'update', async (args) => { updateArgs = args; return { id: 'track-1', instrumentLabel: args.data.instrumentLabel } }],
    ], async () => {
      await assert.rejects(SessionService.updateTrackLabel('track-1', 'Bass', 'user-1', sessionId), (err) => err.statusCode === 404)
      prisma.track.findUnique = async () => ({ id: 'track-1', sessionId: otherSessionId, session: { userId: 'user-1' } })
      await assert.rejects(SessionService.updateTrackLabel('track-1', 'Bass', 'user-1', sessionId), (err) => err.statusCode === 404)
      prisma.track.findUnique = async () => ({ id: 'track-1', sessionId, session: { userId: 'owner' } })
      await assert.rejects(SessionService.updateTrackLabel('track-1', 'Bass', 'user-1', sessionId), (err) => err.statusCode === 403)
      prisma.track.findUnique = async () => ({ id: 'track-1', sessionId, session: { userId: 'user-1' } })
      assert.deepEqual(await SessionService.updateTrackLabel('track-1', 'Bass', 'user-1', sessionId), { id: 'track-1', instrumentLabel: 'Bass' })
      assert.deepEqual(updateArgs, { where: { id: 'track-1' }, data: { instrumentLabel: 'Bass' } })
    })
  })

  it('validates manual pair creation before persisting confirmed in-session pairs', async () => {
    let createArgs
    await withMocks([
      [prisma.session, 'findUnique', async () => null],
      [prisma.trackPair, 'create', async (args) => { createArgs = args; return { id: pairId, ...args.data } }],
    ], async () => {
      await assert.rejects(SessionService.createTrackPair(sessionId, null, 'track-b'), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.createTrackPair(sessionId, 'track-a', 'track-a'), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.createTrackPair(sessionId, 'track-a', 'track-b', 'UNKNOWN'), (err) => err.statusCode === 400)
      await assert.rejects(SessionService.createTrackPair('bad-id', 'track-a', 'track-b'), (err) => err.statusCode === 404)
      await assert.rejects(SessionService.createTrackPair(sessionId, 'track-a', 'track-b'), (err) => err.statusCode === 404)

      prisma.session.findUnique = async () => ({ id: sessionId, userId: 'owner', tracks: [{ id: 'track-a' }, { id: 'track-b' }] })
      await assert.rejects(SessionService.createTrackPair(sessionId, 'track-a', 'track-b', 'MIC_PAIR', 'user-1'), (err) => err.statusCode === 403)
      prisma.session.findUnique = async () => ({ id: sessionId, userId: 'user-1', tracks: [{ id: 'track-a' }] })
      await assert.rejects(SessionService.createTrackPair(sessionId, 'track-a', 'track-b', 'MIC_PAIR', 'user-1'), (err) => err.statusCode === 400)

      prisma.session.findUnique = async () => ({ id: sessionId, userId: 'user-1', tracks: [{ id: 'track-a' }, { id: 'track-b' }] })
      assert.deepEqual(await SessionService.createTrackPair(sessionId, 'track-a', 'track-b', undefined, 'user-1'), {
        id: pairId, sessionId, trackAId: 'track-a', trackBId: 'track-b', pairType: 'MIC_PAIR', isConfirmed: true,
      })
      assert.deepEqual(createArgs.data, { sessionId, trackAId: 'track-a', trackBId: 'track-b', pairType: 'MIC_PAIR', isConfirmed: true })
    })
  })

  it('validates pair identifiers, scope, and owner before deleting a pair', async () => {
    let deleteArgs
    await withMocks([
      [prisma.trackPair, 'findUnique', async () => null],
      [prisma.trackPair, 'delete', async (args) => { deleteArgs = args; return { id: pairId } }],
    ], async () => {
      await assert.rejects(SessionService.deleteTrackPair('bad-id'), (err) => err.statusCode === 404)
      await assert.rejects(SessionService.deleteTrackPair(pairId, 'user-1', 'bad-session'), (err) => err.statusCode === 404)
      await assert.rejects(SessionService.deleteTrackPair(pairId), (err) => err.statusCode === 404)

      prisma.trackPair.findUnique = async () => ({ id: pairId, sessionId: otherSessionId, session: { userId: 'user-1' } })
      await assert.rejects(SessionService.deleteTrackPair(pairId, 'user-1', sessionId), (err) => err.statusCode === 404)
      prisma.trackPair.findUnique = async () => ({ id: pairId, sessionId, session: { userId: 'owner' } })
      await assert.rejects(SessionService.deleteTrackPair(pairId, 'user-1', sessionId), (err) => err.statusCode === 403)
      prisma.trackPair.findUnique = async () => ({ id: pairId, sessionId, session: { userId: 'user-1' } })
      assert.deepEqual(await SessionService.deleteTrackPair(pairId, 'user-1', sessionId), { id: pairId })
      assert.deepEqual(deleteArgs, { where: { id: pairId } })
    })
  })

  it('enforces ownership for classification finalization and diagnostics, with admin read access', async () => {
    const session = { id: sessionId, userId: 'owner', healthScore: 91, tracks: [], trackPairs: [] }
    let updateArgs
    await withMocks([
      [prisma.session, 'findUnique', async () => null],
      [prisma.session, 'update', async (args) => { updateArgs = args; return { ...session, ...args.data } }],
    ], async () => {
      await assert.rejects(SessionService.finalizeClassification(sessionId, 'user-1'), (err) => err.statusCode === 404)
      await assert.rejects(SessionService.getSessionDiagnostics(sessionId, 'user-1'), (err) => err.statusCode === 404)
      prisma.session.findUnique = async () => session
      await assert.rejects(SessionService.finalizeClassification(sessionId, 'user-1'), (err) => err.statusCode === 403)
      await assert.rejects(SessionService.getSessionDiagnostics(sessionId, 'user-1'), (err) => err.statusCode === 403)

      assert.deepEqual(await SessionService.finalizeClassification(sessionId, 'owner'), { ...session, status: 'READY' })
      assert.equal(updateArgs.data.status, 'READY')
      assert.deepEqual(await SessionService.getSessionDiagnostics(sessionId, null, true), {
        session, healthScore: 91, tracks: [], trackPairs: [],
      })
    })
  })
})
