import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import prisma from '../src/config/prisma.js'
import { s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'
import { WalletService } from '../src/services/walletService.js'

const sessionId = '11111111-1111-4111-8111-111111111111'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

async function withMocks(entries, callback) {
  const restores = entries.map(([target, key, implementation]) => replace(target, key, implementation))
  const originalWarn = console.warn
  console.warn = () => {}
  try {
    return await callback()
  } finally {
    restores.reverse().forEach((restore) => restore())
    console.warn = originalWarn
  }
}

describe('session service export white-box branches', () => {
  it('builds audio sources with missing-object and label fallbacks', async () => {
    const session = {
      id: sessionId,
      userId: 'user-1',
      title: 'Fallback Mix',
      status: 'READY',
      healthScore: 88,
      sampleRate: 48000,
      bitDepth: 24,
      trackPairs: [],
      tracks: [
        { id: 't1', fileName: 'unknown.wav', isStereo: false, durationSec: 2, status: 'PENDING', diagnosticResult: null },
        { id: 't2', fileName: 'snare.wav', instrumentLabel: '', detectedLabel: 'Snare', isStereo: true, durationSec: 3, status: 'READY', diagnosticResult: { peak: -1 } },
      ],
    }
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
    ], async () => {
      const result = await SessionService.getSessionAudioSources(sessionId, 'user-1')
      assert.deepEqual(result.session, {
        id: sessionId, title: 'Fallback Mix', status: 'READY', healthScore: 88, sampleRate: 48000, bitDepth: 24,
      })
      assert.equal(result.tracks[0].rawAudioUrl, null)
      assert.equal(result.tracks[0].repairedAudioUrl, null)
      assert.equal(result.tracks[0].rawPreviewUrl, null)
      assert.equal(result.tracks[0].repairedPreviewUrl, null)
      assert.equal(result.tracks[0].label, 'Other')
      assert.equal(result.tracks[1].label, 'Snare')
      assert.equal(result.tracks[1].diagnostic.peak, -1)
    })

    await withMocks([
      [prisma.session, 'findUnique', async () => null],
    ], async () => {
      await assert.rejects(SessionService.getSessionAudioSources(sessionId, 'user-1'), /Sesi tidak ditemukan/)
    })
  })

  it('downloads repaired ZIPs with generated WAV fallback, duplicate names, and S3 failure recovery', async () => {
    const session = {
      id: sessionId,
      userId: 'user-1',
      title: 'A/B Mix',
      status: 'REPAIRED',
      sampleRate: 44100,
      tracks: [
        { id: 't1', fileName: 'same.wav', durationSec: 0.25 },
        { id: 't2', fileName: 'same.wav', durationSec: 0.25 },
        { id: 't3', fileName: 'same.wav', repairedStorageKey: 'repaired/missing.wav', durationSec: 0.5 },
        { id: 't4', fileName: 'original.wav', originalStorageKey: 'raw/original.wav', durationSec: 0.1 },
      ],
    }
    const originalSend = s3Client.send
    let calls = 0
    try {
      await withMocks([
        [prisma.session, 'findUnique', async () => session],
        [s3Client, 'send', async () => {
          calls++
          if (calls === 1) throw new Error('NoSuchKey')
          return { Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } }
        }],
      ], async () => {
        const result = await SessionService.downloadSessionRepairedZip(sessionId, 'user-1')
        assert.equal(result.filename, 'Polaris_Session_A_B_Mix_Repaired.zip')
        assert.equal(calls, 2)
        const zip = new AdmZip(result.buffer)
        const entries = zip.getEntries()
        assert.deepEqual(entries.map((entry) => entry.entryName).sort(), ['FIXED_same.wav', 'original.wav', 'same.wav', 'same_1.wav'])
        const byName = Object.fromEntries(entries.map((entry) => [entry.entryName, entry.getData()]))
        assert.equal(byName['same.wav'].subarray(0, 4).toString(), 'RIFF')
        assert.deepEqual([...byName['original.wav']], [1, 2, 3])
      })
    } finally {
      s3Client.send = originalSend
    }
  })

  it('enforces ZIP download prerequisites before storage access', async () => {
    const session = { id: sessionId, userId: 'user-1', status: 'READY', tracks: [] }
    await assert.rejects(SessionService.downloadSessionRepairedZip('bad-id', 'user-1'), /Sesi tidak ditemukan/)
    await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, 'user-1', { format: 'ogg_bad' }), /Format ekspor tidak valid/)
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
    ], async () => {
      await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, 'user-1'), /belum melalui proses perbaikan/)
      session.status = 'REPAIRED'
      await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, 'user-1'), /belum memiliki berkas trek/)
      await assert.rejects(SessionService.downloadSessionRepairedZip(sessionId, 'other-user'), /Akses ditolak/)
    })
  })

  it('checks report access/diagnostics and distinguishes admin from billed member generation', async () => {
    let session = {
      id: sessionId,
      userId: 'user-1',
      title: 'Audit Mix',
      status: 'READY',
      healthScore: 88,
      tracks: [],
      trackPairs: [],
    }
    const debitCalls = []
    const creditCalls = []
    await assert.rejects(SessionService.generateSessionReportPdf('bad-id', 'user-1'), /Sesi tidak ditemukan/)
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [WalletService, 'debitWithBalanceCheck', async (...args) => debitCalls.push(args)],
      [WalletService, 'creditToken', async (...args) => creditCalls.push(args)],
    ], async () => {
      await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'other-user'), /Akses ditolak/)

      session = { ...session, healthScore: null, tracks: [{ diagnosticResult: null }] }
      await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'user-1'), /belum memiliki laporan diagnostik/)

      session = { ...session, healthScore: 88, tracks: [], trackPairs: [] }
      const adminPdf = await SessionService.generateSessionReportPdf(sessionId, 'admin-1', true)
      assert.match(adminPdf.filename, /Audit_Mix/)
      assert.equal(adminPdf.buffer.subarray(0, 4).toString(), '%PDF')
      assert.equal(debitCalls.length, 0)

      const memberPdf = await SessionService.generateSessionReportPdf(sessionId, 'user-1')
      assert.match(memberPdf.filename, /Audit_Mix/)
      assert.equal(debitCalls.length, 1)
      assert.deepEqual(debitCalls[0].slice(0, 3), ['user-1', 2, 'DEDUCTION'])
      assert.equal(creditCalls.length, 0)
    })
  })

  it('refunds a billed report when PDF rendering fails and contains refund failures', async () => {
    const brokenTrack = new Proxy({ diagnosticResult: { truePeakDbfs: -1 } }, {
      get(target, key) {
        if (key === 'fileName') throw new Error('Synthetic PDF rendering failure')
        return target[key]
      },
    })
    const session = {
      id: sessionId,
      userId: 'user-1',
      title: 'Refund Audit',
      status: 'READY',
      healthScore: 80,
      tracks: [brokenTrack],
      trackPairs: [],
    }
    const credits = []
    const errors = []
    const originalError = console.error
    console.error = (...args) => errors.push(args)
    try {
      await withMocks([
        [prisma.session, 'findUnique', async () => session],
        [WalletService, 'debitWithBalanceCheck', async () => {}],
        [WalletService, 'creditToken', async (...args) => { credits.push(args) }],
      ], async () => {
        await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'user-1'), /Synthetic PDF rendering failure/)
        assert.equal(credits.length, 1)
        assert.deepEqual(credits[0].slice(0, 3), ['user-1', 2, 'REFUND'])

        WalletService.creditToken = async () => { throw new Error('Synthetic refund failure') }
        await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'user-1'), /Synthetic PDF rendering failure/)
        assert.equal(errors.length, 1)
        assert.match(errors[0][0], /Report Auto-Refund Failed/)
      })
    } finally {
      console.error = originalError
    }
  })
})
