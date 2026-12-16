import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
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

  it('archives actual stored bytes and deduplicates entry names', async () => {
    const session = {
      id: sessionId,
      userId: 'user-1',
      title: 'A/B Mix',
      status: 'REPAIRED',
      tracks: [
        { id: 't1', fileName: 'same.wav', repairedStorageKey: 'repaired/one.wav' },
        { id: 't2', fileName: 'same.wav', repairedStorageKey: 'repaired/two.wav' },
        { id: 't3', fileName: 'same.wav', repairedStorageKey: 'repaired/three.wav' },
      ],
    }
    const sources = {
      'repaired/one.wav': Buffer.from('first WAV'),
      'repaired/two.wav': Buffer.from('second WAV'),
      'repaired/three.wav': Buffer.from('repaired WAV'),
    }
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [s3Client, 'send', async (command) => {
        const bytes = sources[command.input.Key]
        if (command instanceof HeadObjectCommand) return { ContentLength: bytes.length }
        assert.ok(command instanceof GetObjectCommand)
        return { Body: bytes }
      }],
    ], async () => {
      const result = await SessionService.downloadSessionRepairedZip(sessionId, 'user-1')
      assert.equal(result.filename, 'Polaris_Session_A_B_Mix_Repaired.zip')
      const zip = new AdmZip(result.buffer)
      assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(), ['FIXED_same.wav', 'FIXED_same_1.wav', 'FIXED_same_2.wav'])
      assert.deepEqual(zip.readFile('FIXED_same.wav'), sources['repaired/one.wav'])
      assert.deepEqual(zip.readFile('FIXED_same_1.wav'), sources['repaired/two.wav'])
      assert.deepEqual(zip.readFile('FIXED_same_2.wav'), sources['repaired/three.wav'])
    })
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
    const balanceChecks = []
    await assert.rejects(SessionService.generateSessionReportPdf('bad-id', 'user-1'), /Sesi tidak ditemukan/)
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [WalletService, 'ensureSufficientBalance', async (...args) => balanceChecks.push(args)],
      [WalletService, 'debitWithBalanceCheck', async (...args) => debitCalls.push(args)],
    ], async () => {
      await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'other-user'), /Akses ditolak/)

      session = { ...session, healthScore: null, tracks: [{ diagnosticResult: null }] }
      await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'user-1'), /belum memiliki laporan diagnostik/)

      session = { ...session, healthScore: 88, tracks: [], trackPairs: [] }
      const adminPdf = await SessionService.generateSessionReportPdf(sessionId, 'admin-1', true)
      assert.match(adminPdf.filename, /Audit_Mix/)
      assert.equal(adminPdf.buffer.subarray(0, 4).toString(), '%PDF')
      assert.equal(balanceChecks.length, 0)
      assert.equal(debitCalls.length, 0)

      const memberPdf = await SessionService.generateSessionReportPdf(sessionId, 'user-1')
      assert.match(memberPdf.filename, /Audit_Mix/)
      assert.deepEqual(balanceChecks, [['user-1', 2, 'mengunduh laporan audit PDF']])
      assert.equal(debitCalls.length, 1)
      assert.deepEqual(debitCalls[0].slice(0, 3), ['user-1', 2, 'DEDUCTION'])
    })
  })

  it('rejects insufficient balance before rendering the PDF', async () => {
    const track = {
      diagnosticResult: { truePeakDbfs: -1 },
      get fileName() { assert.fail('PDF rendering began before the balance check') },
    }
    const session = {
      id: sessionId,
      userId: 'user-1',
      title: 'Report Billing',
      status: 'READY',
      healthScore: 80,
      tracks: [track],
      trackPairs: [],
    }
    const insufficient = Object.assign(new Error('Saldo token tidak mencukupi'), { statusCode: 402 })
    await withMocks([
      [prisma.session, 'findUnique', async () => session],
      [WalletService, 'ensureSufficientBalance', async () => { throw insufficient }],
      [WalletService, 'debitWithBalanceCheck', async () => { assert.fail('Report unexpectedly billed') }],
    ], async () => {
      await assert.rejects(SessionService.generateSessionReportPdf(sessionId, 'user-1'), (error) => error === insufficient)
    })
  })
})
