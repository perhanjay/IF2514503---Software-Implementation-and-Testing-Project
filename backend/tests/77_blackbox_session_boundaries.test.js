import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import jwt from 'jsonwebtoken';
import PDFDocument from 'pdfkit';
import request from 'supertest';
import app from '../src/app.js';
import { getJwtSecret } from '../src/config/jwt.js';
import prisma from '../src/config/prisma.js';
import { BUCKET_NAME, ensureBucketExists, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { createTestUser, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

const SESSION_API = '/api/v1/sessions';
const MIB = 1024 * 1024;
const TRACK_LIMIT_BYTES = 250 * MIB;
const UNKNOWN_SESSION = '00000000-0000-0000-0000-000000000000';

function audioFile(name, size = 1) {
  return { name, size, type: 'audio/wav' };
}

function assertJsonError(response, expectedStatus, expectedMessage) {
  assert.equal(response.status, expectedStatus, response.text);
  assert.match(response.headers['content-type'], /^application\/json\b/);
  assert.match(response.body.error, expectedMessage);
}

function sessionFixture(userId, status, tracks = []) {
  return prisma.session.create({
    data: {
      userId,
      title: 'Black Box Session',
      status,
      tracks: { create: tracks }
    },
    include: { tracks: true }
  });
}

function trackFixture(fileName, diagnosticResult) {
  return {
    fileName,
    originalStorageKey: `blackbox-fixtures/${randomUUID()}/${fileName}`,
    durationSec: 3,
    status: 'ANALYZED',
    diagnosticResult
  };
}

describe('Black Box session API boundaries', () => {
  const fixtureUserIds = [];
  let owner;
  let anotherEngineer;

  async function engineer(balance = 5) {
    const { user } = await createTestUser({ balance, email: `session-bb-${randomUUID()}${TEST_EMAIL_DOMAIN}` });
    fixtureUserIds.push(user.id);
    return {
      userId: user.id,
      balance,
      authorization: `Bearer ${jwt.sign({ userId: user.id, role: user.role }, getJwtSecret(), { expiresIn: '1h' })}`
    };
  }

  before(async () => {
    owner = await engineer();
    anotherEngineer = await engineer();
  });

  after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: fixtureUserIds } } });
  });

  // UC-10 and direct-r2-session-upload. Limits apply to declared metadata before anything is persisted.
  describe('POST /api/v1/sessions/upload-init', () => {
    const invalidMetadata = [
      ['01', 'zero declared files', [], /daftar berkas/i],
      ['02', '51 declared files', Array.from({ length: 51 }, (_, index) => audioFile(`stem-${index}.wav`)), /maksimal 50/i],
      ['03', 'a zero-byte file', [audioFile('empty.wav', 0)], /ukuran.*tidak valid/i],
      ['04', 'a file one byte over 250 MiB', [audioFile('oversized.wav', TRACK_LIMIT_BYTES + 1)], /ukuran berkas.*250 MB/i],
      ['05', 'a session one byte over 500 MiB', [audioFile('left.wav', TRACK_LIMIT_BYTES), audioFile('right.wav', TRACK_LIMIT_BYTES), audioFile('extra.wav')], /total ukuran.*500 MB/i],
      ['06', 'a ZIP among otherwise valid WAV metadata', [audioFile('left.wav'), { name: 'bundle.zip', size: 80, type: 'application/zip' }], /arsip.*zip/i],
      ['07', 'a WAV filename with a non-audio MIME type', [{ ...audioFile('stem.wav'), type: 'text/plain' }], /tipe MIME.*tidak didukung/i]
    ];

    for (const [id, input, files, message] of invalidMetadata) {
      it(`BB-SES-INIT-${id}: rejects ${input} with 400 and creates no records or URLs`, async () => {
        const sessionsBefore = await prisma.session.count({ where: { userId: owner.userId } });
        const tracksBefore = await prisma.track.count({ where: { session: { userId: owner.userId } } });
        const response = await request(app)
          .post(`${SESSION_API}/upload-init`)
          .set('Authorization', owner.authorization)
          .send({ title: 'Invalid metadata', files });

        assertJsonError(response, 400, message);
        assert.equal(response.body.session, undefined);
        assert.equal(response.body.presignedUrls, undefined);
        assert.equal(await prisma.session.count({ where: { userId: owner.userId } }), sessionsBefore);
        assert.equal(await prisma.track.count({ where: { session: { userId: owner.userId } } }), tracksBefore);
      });
    }

    it('BB-SES-INIT-08: accepts exactly 50 files, 250 MiB for one file, and 500 MiB total with 201', async () => {
      // Metadata only. The 48 intermediate one-byte declarations also exercise the lower size boundary.
      const files = [
        audioFile('largest.wav', TRACK_LIMIT_BYTES),
        ...Array.from({ length: 48 }, (_, index) => audioFile(`stem-${index}.wav`)),
        audioFile('last.wav', TRACK_LIMIT_BYTES - 48)
      ];
      const response = await request(app)
        .post(`${SESSION_API}/upload-init`)
        .set('Authorization', owner.authorization)
        .send({ title: 'Exact limits', files });

      assert.equal(response.status, 201, response.text);
      const { session, presignedUrls } = response.body;
      assert.equal(session.status, 'UPLOADING');
      assert.equal(presignedUrls.length, 50);
      assert.equal(new Set(presignedUrls.map(({ fileKey }) => fileKey)).size, 50);
      const tracks = await prisma.track.findMany({ where: { sessionId: session.id } });
      assert.equal(tracks.length, 50);
      assert.deepEqual(tracks.map(({ fileName }) => fileName).sort(), files.map(({ name }) => name).sort());
      const tracksById = new Map(tracks.map((track) => [track.id, track]));
      for (const { trackId, fileKey, uploadUrl } of presignedUrls) {
        assert.ok(fileKey.startsWith(`sessions/${session.id}/staging/`));
        assert.equal(tracksById.get(trackId)?.originalStorageKey, fileKey);
        assert.equal(tracksById.get(trackId)?.status, 'PENDING');
        assert.equal(new URL(uploadUrl).searchParams.get('X-Amz-Expires'), '3600');
      }
    });
  });

  // UC-10 completion uses actual objects in the integration suite's MinIO bucket.
  describe('POST /api/v1/sessions/:id/complete-upload', () => {
    async function stagingFixture(t, files) {
      await ensureBucketExists();
      const response = await request(app)
        .post(`${SESSION_API}/upload-init`)
        .set('Authorization', owner.authorization)
        .send({ title: 'Completion fixture', files });
      assert.equal(response.status, 201, response.text);
      const { session, presignedUrls } = response.body;
      const prefix = `sessions/${session.id}/`;
      t.after(async () => {
        const { Contents = [] } = await s3Client.send(new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: prefix }));
        await Promise.all(Contents.map(({ Key }) => s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key }))));
      });
      return { session, presignedUrls };
    }

    function complete(sessionId, engineerFixture = owner) {
      return request(app)
        .post(`${SESSION_API}/${sessionId}/complete-upload`)
        .set('Authorization', engineerFixture.authorization);
    }

    it('BB-SES-COMP-01: returns 404 for a well-formed session ID that does not exist', async () => {
      assertJsonError(await complete(UNKNOWN_SESSION), 404, /sesi tidak ditemukan/i);
    });

    it('BB-SES-COMP-02: denies a different engineer with 403 and preserves the upload state', async () => {
      const session = await sessionFixture(owner.userId, 'UPLOADING');
      assertJsonError(await complete(session.id, anotherEngineer), 403, /bukan pemilik sesi/i);
      assert.equal((await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).status, 'UPLOADING');
    });

    for (const [id, status, expectedStatus, message] of [
      ['03', 'PROCESSING', 409, /sedang dalam proses/i],
      ['04', 'EXPIRED', 400, /status sesi tidak memungkinkan/i]
    ]) {
      it(`BB-SES-COMP-${id}: rejects a ${status} session with ${expectedStatus} and preserves its state`, async () => {
        const session = await sessionFixture(owner.userId, status);
        assertJsonError(await complete(session.id), expectedStatus, message);
        assert.equal((await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).status, status);
      });
    }

    for (const [id, failingFile, stagedBody, message] of [
      ['05', 'missing.wav', undefined, /missing\.wav.*belum selesai diunggah/i],
      ['06', 'empty.wav', Buffer.alloc(0), /empty\.wav.*kosong/i],
      ['07', 'broken.wav', Buffer.from('ordinary text, not audio'), /broken\.wav.*(?:rusak|korup|tidak valid)/i]
    ]) {
      it(`BB-SES-COMP-${id}: returns 400 for ${failingFile} without promoting an otherwise valid stem`, async (t) => {
        const validWave = await readFile(new URL('../../sample-stems/01_Kick_In.wav', import.meta.url));
        const { session, presignedUrls } = await stagingFixture(t, [
          audioFile('kick.wav', validWave.length),
          audioFile(failingFile, stagedBody?.length || 1)
        ]);
        const [valid, failing] = presignedUrls;
        await s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: valid.fileKey, Body: validWave, ContentType: 'audio/wav' }));
        if (stagedBody !== undefined) {
          await s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: failing.fileKey, Body: stagedBody, ContentType: 'audio/wav' }));
        }

        assertJsonError(await complete(session.id), 400, message);
        const persisted = await prisma.session.findUniqueOrThrow({ where: { id: session.id }, include: { tracks: true } });
        assert.equal(persisted.status, 'UPLOADING');
        assert.equal(persisted.tracks.length, 2);
        for (const { trackId, fileKey } of presignedUrls) {
          const track = persisted.tracks.find(({ id: persistedId }) => persistedId === trackId);
          assert.equal(track.status, 'PENDING');
          assert.equal(track.originalStorageKey, fileKey);
        }
        const head = await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: valid.fileKey }));
        assert.equal(head.ContentLength, validWave.length);
        const raw = await s3Client.send(new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: `sessions/${session.id}/raw/` }));
        assert.equal(raw.KeyCount, 0);
      });
    }
  });

  // UC-12. The two valid candidate tracks belong to the same completed upload unless a case says otherwise.
  describe('POST /api/v1/sessions/:id/pairs', () => {
    function pairRequest(sessionId, body, caller = owner) {
      return request(app)
        .post(`${SESSION_API}/${sessionId}/pairs`)
        .set('Authorization', caller.authorization)
        .send(body);
    }

    function pairSession() {
      return sessionFixture(owner.userId, 'READY', [trackFixture('Snare_Top.wav'), trackFixture('Snare_Bottom.wav')]);
    }

    function candidatePair(session) {
      const [trackA, trackB] = session.tracks;
      return { trackAId: trackA.id, trackBId: trackB.id };
    }

    async function assertPairRejected(response, expectedStatus, message, ...sessionIds) {
      assertJsonError(response, expectedStatus, message);
      assert.equal(response.body.pair, undefined);
      assert.equal(await prisma.trackPair.count({ where: { sessionId: { in: sessionIds } } }), 0);
    }

    const rejectedPairs = [
      ['01', 'one track ID missing', /kedua trek wajib/i, ({ trackAId }) => ({ trackAId })],
      ['02', 'the same track in both slots', /dirinya sendiri/i, ({ trackAId }) => ({ trackAId, trackBId: trackAId })],
      ['03', 'an unsupported pair type', /tipe pasangan.*tidak valid/i, (pair) => ({ ...pair, pairType: 'MONO' })]
    ];

    for (const [id, input, message, pairBody] of rejectedPairs) {
      it(`BB-SES-PAIR-${id}: rejects ${input} with 400 and creates no pair`, async () => {
        const session = await pairSession();
        const response = await pairRequest(session.id, pairBody(candidatePair(session)));
        await assertPairRejected(response, 400, message, session.id);
      });
    }

    it('BB-SES-PAIR-04: rejects a track from another session of the same owner with 400 and creates no pair', async () => {
      const session = await pairSession();
      const other = await sessionFixture(owner.userId, 'READY', [trackFixture('Other_Take.wav')]);
      const response = await pairRequest(session.id, { trackAId: session.tracks[0].id, trackBId: other.tracks[0].id });
      await assertPairRejected(response, 400, /bukan bagian dari sesi/i, session.id, other.id);
    });

    it('BB-SES-PAIR-05: denies a different engineer with 403 and creates no pair', async () => {
      const session = await pairSession();
      const response = await pairRequest(session.id, candidatePair(session), anotherEngineer);
      await assertPairRejected(response, 403, /bukan pemilik sesi/i, session.id);
    });

    it('BB-SES-PAIR-06: rejects pairing while the upload is unfinished with 409 and creates no pair', async () => {
      const tracks = ['Snare_Top.wav', 'Snare_Bottom.wav'].map((fileName) => ({
        fileName,
        originalStorageKey: `blackbox-fixtures/${randomUUID()}/${fileName}`,
        status: 'PENDING'
      }));
      const session = await sessionFixture(owner.userId, 'UPLOADING', tracks);
      const response = await pairRequest(session.id, candidatePair(session));
      await assertPairRejected(response, 409, /unggahan sesi belum selesai/i, session.id);
    });

    it('BB-SES-PAIR-07: accepts two distinct tracks with the default confirmed MIC_PAIR and 201', async () => {
      const session = await pairSession();
      const proposedPair = candidatePair(session);
      const response = await pairRequest(session.id, proposedPair);

      assert.equal(response.status, 201, response.text);
      const pairs = await prisma.trackPair.findMany({ where: { sessionId: session.id } });
      assert.equal(pairs.length, 1);
      const [pair] = pairs;
      assert.equal(response.body.pair.id, pair.id);
      assert.equal(pair.trackAId, proposedPair.trackAId);
      assert.equal(pair.trackBId, proposedPair.trackBId);
      assert.equal(pair.pairType, 'MIC_PAIR');
      assert.equal(pair.isConfirmed, true);
    });
  });

  // UC-18. Seed diagnostic records directly so the tests isolate PDF generation and billing from DSP jobs.
  describe('GET /api/v1/sessions/:id/report', () => {
    function diagnosedSession(userId) {
      return sessionFixture(userId, 'READY', [trackFixture('Reviewed.wav', {
        create: { truePeakDbfs: -3, healthStatus: 'Clean' }
      })]);
    }

    async function assertNoCharge(account) {
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: account.userId } });
      assert.equal(wallet.balance, account.balance);
      assert.equal(await prisma.tokenTransaction.count({ where: { userId: account.userId } }), 0);
    }

    function assertReportError(response, expectedStatus, message) {
      assertJsonError(response, expectedStatus, message);
      assert.equal(response.headers['x-tokens-charged'], undefined);
      assert.equal(response.headers['content-disposition'], undefined);
    }

    it('BB-SES-PDF-01: rejects a ready session without diagnostics with 400 and does not charge', async () => {
      const session = await sessionFixture(owner.userId, 'READY', [trackFixture('Unreviewed.wav')]);
      const response = await request(app).get(`${SESSION_API}/${session.id}/report`).set('Authorization', owner.authorization);
      assertReportError(response, 400, /belum memiliki laporan diagnostik/i);
      await assertNoCharge(owner);
    });

    it('BB-SES-PDF-02: rejects an unfinished upload with 409 and does not charge', async () => {
      const session = await sessionFixture(owner.userId, 'UPLOADING');
      const response = await request(app).get(`${SESSION_API}/${session.id}/report`).set('Authorization', owner.authorization);
      assertReportError(response, 409, /unggahan sesi belum selesai/i);
      await assertNoCharge(owner);
    });

    it('BB-SES-PDF-03: rejects a diagnosed session request without authentication with 401 and does not charge', async () => {
      const session = await diagnosedSession(owner.userId);
      const response = await request(app).get(`${SESSION_API}/${session.id}/report`);
      assertReportError(response, 401, /token tidak disertakan/i);
      await assertNoCharge(owner);
    });

    it('BB-SES-PDF-04: rejects a different engineer with 403 and charges neither account', async () => {
      const session = await diagnosedSession(owner.userId);
      const response = await request(app).get(`${SESSION_API}/${session.id}/report`).set('Authorization', anotherEngineer.authorization);
      assertReportError(response, 403, /bukan pemilik sesi/i);
      await assertNoCharge(owner);
      await assertNoCharge(anotherEngineer);
    });

    it('BB-SES-PDF-05: rejects an otherwise eligible owner with one token with 402 and no ledger entry', async () => {
      const account = await engineer(1);
      const session = await diagnosedSession(account.userId);
      const response = await request(app).get(`${SESSION_API}/${session.id}/report`).set('Authorization', account.authorization);
      assertReportError(response, 402, /saldo token tidak mencukupi/i);
      await assertNoCharge(account);
    });

    it('BB-SES-PDF-06: returns a PDF with 200 and debits exactly two tokens at the minimum balance', async () => {
      const account = await engineer(2);
      const session = await diagnosedSession(account.userId);
      const response = await request(app)
        .get(`${SESSION_API}/${session.id}/report`)
        .set('Authorization', account.authorization)
        .responseType('blob');

      assert.equal(response.status, 200, response.text);
      assert.match(response.headers['content-type'], /^application\/pdf\b/);
      assert.match(response.headers['content-disposition'], /^attachment; filename=".*\.pdf"/);
      assert.equal(Buffer.from(response.body).toString('ascii', 0, 4), '%PDF');
      assert.equal(response.headers['x-tokens-charged'], '2');
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: account.userId } });
      assert.equal(wallet.balance, 0);
      const transactions = await prisma.tokenTransaction.findMany({
        where: { userId: account.userId },
        select: { type: true, amount: true, referenceId: true }
      });
      assert.deepEqual(transactions, [{ type: 'DEDUCTION', amount: -2, referenceId: session.id }]);
    });

    it('BB-SES-PDF-07: leaves the balance intact after rendering fails and charges once on retry', async (t) => {
      const account = await engineer(2);
      const session = await diagnosedSession(account.userId);
      const endpoint = `${SESSION_API}/${session.id}/report`;
      const render = t.mock.method(PDFDocument.prototype, 'end', function () {
        this.emit('error', new Error('Synthetic PDF rendering failure'));
      }, { times: 1 });
      const refund = t.mock.method(WalletService, 'creditToken', async () => {
        throw new Error('Synthetic refund transaction failure');
      });

      const failed = await request(app).get(endpoint).set('Authorization', account.authorization);
      assertReportError(failed, 500, /Synthetic PDF rendering failure/);
      assert.equal(render.mock.callCount(), 1);
      await assertNoCharge(account);
      assert.equal(refund.mock.callCount(), 0);

      const downloaded = await request(app).get(endpoint)
        .set('Authorization', account.authorization)
        .responseType('blob');
      assert.equal(downloaded.status, 200, downloaded.text);
      assert.match(downloaded.headers['content-type'], /^application\/pdf\b/);
      assert.equal(downloaded.headers['x-tokens-charged'], '2');
      assert.equal(downloaded.body.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.match(downloaded.body.subarray(-32).toString('ascii'), /%%EOF\s*$/);
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: account.userId } });
      assert.equal(wallet.balance, 0);
      assert.deepEqual(await prisma.tokenTransaction.findMany({
        where: { userId: account.userId },
        select: { type: true, amount: true, referenceId: true }
      }), [{ type: 'DEDUCTION', amount: -2, referenceId: session.id }]);
    });
  });
});
