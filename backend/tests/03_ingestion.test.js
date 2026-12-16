import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import AdmZip from 'adm-zip';
import { PutObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { s3Client, BUCKET_NAME } from '../src/config/s3.js';
import { createTestUser, cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

function makeWavBuffer(durationSec = 1.0, sampleRate = 48000, numChannels = 1, { bitDepth = 16, silent = false } = {}) {
  const numSamples = Math.round(durationSec * sampleRate);
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  // fmt subchunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitDepth, 34);

  // data subchunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  if (!silent) {
    for (let frame = 0; frame < numSamples; frame++) {
      const sample = Math.round((2 ** (bitDepth - 3)) * Math.sin(2 * Math.PI * 440 * frame / sampleRate));
      for (let ch = 0; ch < numChannels; ch++) {
        buffer.writeIntLE(sample, 44 + frame * blockAlign + ch * bytesPerSample, bytesPerSample);
      }
    }
  }
  return buffer;
}

function makeAiffBuffer(durationSec = 0.2, sampleRate = 48000, numChannels = 1) {
  const numSampleFrames = Math.floor(durationSec * sampleRate);
  const bytesPerSample = 2;
  const dataSize = numSampleFrames * numChannels * bytesPerSample;
  const totalPayload = 4 + 26 + 16 + dataSize;
  const buffer = Buffer.alloc(8 + totalPayload);

  buffer.write('FORM', 0);
  buffer.writeUInt32BE(totalPayload, 4);
  buffer.write('AIFF', 8);

  buffer.write('COMM', 12);
  buffer.writeUInt32BE(18, 16);
  buffer.writeInt16BE(numChannels, 20);
  buffer.writeUInt32BE(numSampleFrames, 22);
  buffer.writeInt16BE(16, 26);
  // 80-bit IEEE 754 extended for 48000 Hz (0x400E 0xBB80 ...)
  const srBytes = [0x40, 0x0e, 0xbb, 0x80, 0, 0, 0, 0, 0, 0];
  srBytes.forEach((b, idx) => buffer.writeUInt8(b, 28 + idx));

  buffer.write('SSND', 38);
  buffer.writeUInt32BE(8 + dataSize, 42);
  buffer.writeUInt32BE(0, 46);
  buffer.writeUInt32BE(0, 50);
  buffer.writeInt16BE(1024, 54);

  return buffer;
}

describe('Phase T3: Multitrack Ingestion & Alignment Verification (UC-10, UC-11)', () => {
  let userFixture;
  let userJwtToken;

  before(async () => {
    await cleanupTestData();

    userFixture = await createTestUser({
      name: 'Ingestion & Alignment Engineer',
      email: `ingestion-tester-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'ProIngestion2026!'
    });

    userJwtToken = jwt.sign(
      { userId: userFixture.user.id, role: userFixture.user.role },
      process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
      { expiresIn: '7d' }
    );
  });

  after(async () => {
    await cleanupTestData();
  });

  describe('Studio ZIP integrity regression', () => {
    async function uploadAndVerify(t, first, second) {
      const archive = new AdmZip();
      archive.addFile('First.wav', first);
      archive.addFile('Second.wav', second);
      const authorize = (req) => req.set('Authorization', `Bearer ${userJwtToken}`);
      const uploaded = await authorize(request(app).post('/api/v1/sessions/upload-direct'))
        .field('title', 'Integrity regression')
        .attach('files', archive.toBuffer(), 'stems.zip');
      assert.equal(uploaded.status, 201, uploaded.text);
      const session = uploaded.body.session;
      const endpoint = `/api/v1/sessions/${session.id}`;
      t.after(async () => {
        const deleted = await authorize(request(app).delete(endpoint));
        assert.equal(deleted.status, 200);
      });
      const verified = await authorize(request(app).post(`${endpoint}/verify-integrity`));
      assert.equal(verified.status, 200, verified.text);
      return { session, verification: verified.body.verificationSummary, verifiedSession: verified.body.session };
    }

    it('warns about 44.1 and 48 kHz stems even at matching duration', async (t) => {
      const { session, verification } = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer(1, 44100));
      assert.equal(verification.status, 'WARNING');
      assert.equal(verification.isZeroAligned, true);
      assert.match(verification.sampleRateConsistency, /44\.1.*48/);
      assert.match(verification.message, /sample rate/i);
      assert.equal(session.sampleRate, null);
    });

    it('reports uniform 44.1 kHz accurately and warns that Studio expects 48 kHz', async (t) => {
      const { session, verification } = await uploadAndVerify(t, makeWavBuffer(1, 44100), makeWavBuffer(1, 44100));
      assert.equal(session.sampleRate, 44100);
      assert.equal(verification.sampleRateConsistency, '44.1 kHz Uniform');
      assert.equal(verification.status, 'WARNING');
      assert.match(verification.message, /48 kHz/);
    });

    it('warns when a stem is digitally silent without misreporting alignment', async (t) => {
      const { verification } = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer(1, 48000, 1, { silent: true }));
      assert.equal(verification.status, 'WARNING');
      assert.equal(verification.allTracksAudible, false);
      assert.equal(verification.isZeroAligned, true);
      assert.match(verification.message, /Second\.wav.*hening|hening.*Second\.wav/i);
    });

    it('records a common 16-bit depth and leaves mixed bit depths unspecified', async (t) => {
      const uniform = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer());
      assert.equal(uniform.session.bitDepth, 16);
      assert.equal(uniform.verifiedSession.bitDepth, 16);
      const mixed = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer(1, 48000, 1, { bitDepth: 24 }));
      assert.equal(mixed.session.bitDepth, null);
      assert.equal(mixed.verifiedSession.bitDepth, null);
      assert.equal(mixed.verification.status, 'PASSED');
    });

    it('accepts a difference of exactly 0.1 seconds and warns one sample beyond it', async (t) => {
      const aligned = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer(1.1));
      assert.equal(aligned.verification.status, 'PASSED');
      assert.equal(aligned.verification.isZeroAligned, true);
      assert.equal(aligned.verification.durationDeviationSec, 0.1);
      const drifted = await uploadAndVerify(t, makeWavBuffer(), makeWavBuffer(1.1 + 1 / 48000));
      assert.equal(drifted.verification.status, 'WARNING');
      assert.equal(drifted.verification.isZeroAligned, false);
      assert.ok(drifted.verification.durationDeviationSec > 0.1);
    });
  });

  // ==========================================
  // SECTION 1: NEGATIVE & CORRUPTION TESTS FIRST
  // ==========================================
  describe('1. Negative & Corruption Tests (Happy Path Last Principle)', () => {
    it('NV-01: harus menolak upload-init jika daftar file kosong (files: []) (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({
          title: 'Empty Files Session',
          files: []
        });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /daftar berkas file audio wajib disertakan/i);
    });

    it('NV-02: harus menolak upload-init jika body tidak menyertakan properti files (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({
          title: 'No Files Property Session'
        });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /daftar berkas file audio wajib disertakan/i);
    });

    it('NV-02b: harus menolak upload-init jika metadata file tidak valid (zip, format tak didukung, >50 file, >250MB, >500MB total, atau ukuran <= 0)', async () => {
      const cases = [
        [{ name: 'bundle.zip', size: 2048, type: 'application/zip' }],
        [{ name: 'notes.txt', size: 1024, type: 'text/plain' }],
        [{ name: 'empty.wav', size: 0, type: 'audio/wav' }],
        [{ name: 'giant.wav', size: 251 * 1024 * 1024, type: 'audio/wav' }],
        Array.from({ length: 51 }, (_, i) => ({ name: `track-${i}.wav`, size: 1024, type: 'audio/wav' })),
        [
          { name: 'part1.wav', size: 200 * 1024 * 1024, type: 'audio/wav' },
          { name: 'part2.wav', size: 200 * 1024 * 1024, type: 'audio/wav' },
          { name: 'part3.wav', size: 150 * 1024 * 1024, type: 'audio/wav' },
        ],
      ];

      for (const files of cases) {
        const res = await request(app)
          .post('/api/v1/sessions/upload-init')
          .set('Authorization', `Bearer ${userJwtToken}`)
          .send({ title: 'Invalid Init Metadata', files });
        assert.equal(res.status, 400);
      }
    });

    it('NV-03: harus menolak upload-direct jika tidak ada berkas yang dilampirkan (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .field('title', 'Direct Upload Tanpa Berkas');

      assert.equal(res.status, 400);
      assert.match(res.body.error, /pilih minimal satu berkas audio/i);
    });

    it('NV-04: harus menolak verifikasi integritas pada session ID yang tidak terdaftar (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/sessions/SESSION-NONEXISTENT-999/verify-integrity')
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 400);
      assert.match(res.body.error, /sesi tidak ditemukan/i);
    });

    it('NV-05: harus menolak verifikasi integritas pada sesi kosong yang belum memiliki berkas trek (400)', async () => {
      // Buat sesi kosong tanpa track
      const emptySession = await prisma.session.create({
        data: {
          userId: userFixture.user.id,
          title: 'Sesi Tanpa Stem',
          status: 'CREATED'
        }
      });

      const res = await request(app)
        .post(`/api/v1/sessions/${emptySession.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 400);
      assert.match(res.body.error, /belum memiliki berkas track audio/i);
    });
  });

  // ==========================================
  // SECTION 2: BOUNDARY & EDGE SYNCHRONIZATION CASES
  // ==========================================
  describe('2. Boundary & Edge Synchronization Cases', () => {
    it('ED-01: harus menolak akses rute sesi tanpa header Authorization (401 Unauthorized)', async () => {
      const res = await request(app).get('/api/v1/sessions');
      assert.equal(res.status, 401);
      assert.match(res.body.error, /token tidak disertakan/i);
    });

    it('ED-02: Boundary Desync: harus mendeteksi selisih durasi > 0.1s dan menandai status WARNING (UC-11)', async () => {
      await Promise.all([
        s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: 'dummy-key-1', Body: makeWavBuffer(1.0, 48000, 1), ContentType: 'audio/wav' })),
        s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: 'dummy-key-2', Body: makeWavBuffer(1.35, 48000, 1), ContentType: 'audio/wav' })),
      ]);

      // Buat sesi dengan 2 track: durasi 1.0s dan 1.35s (selisih 0.35s > toleransi 0.1s)
      const desyncSession = await prisma.session.create({
        data: {
          userId: userFixture.user.id,
          title: 'Sesi Out of Sync Multitrack',
          status: 'READY',
          tracks: {
            create: [
              {
                fileName: 'Kick.wav',
                originalStorageKey: 'dummy-key-1',
                durationSec: 1.0,
                status: 'ANALYZED'
              },
              {
                fileName: 'Snare.wav',
                originalStorageKey: 'dummy-key-2',
                durationSec: 1.35,
                status: 'ANALYZED'
              }
            ]
          }
        }
      });

      const res = await request(app)
        .post(`/api/v1/sessions/${desyncSession.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.verificationSummary.status, 'WARNING');
      assert.equal(res.body.verificationSummary.isZeroAligned, false);
      assert.equal(Math.round(res.body.verificationSummary.durationDeviationSec * 100) / 100, 0.35);
      assert.match(res.body.verificationSummary.message, /terdapat selisih durasi/i);
    });

    it('ED-03: Boundary Sync Tolerance: harus meloloskan selisih durasi <= 0.1s sebagai zero-aligned PASSED (UC-11)', async () => {
      await Promise.all([
        s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: 'dummy-key-3', Body: makeWavBuffer(2.0, 48000, 1), ContentType: 'audio/wav' })),
        s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: 'dummy-key-4', Body: makeWavBuffer(2.06, 48000, 1), ContentType: 'audio/wav' })),
      ]);

      // Buat sesi dengan 2 track: durasi 2.00s dan 2.06s (selisih 0.06s <= toleransi 0.1s)
      const borderSyncSession = await prisma.session.create({
        data: {
          userId: userFixture.user.id,
          title: 'Sesi Borderline Sync Multitrack',
          status: 'READY',
          tracks: {
            create: [
              {
                fileName: 'Bass.wav',
                originalStorageKey: 'dummy-key-3',
                durationSec: 2.00,
                status: 'ANALYZED'
              },
              {
                fileName: 'Guitar.wav',
                originalStorageKey: 'dummy-key-4',
                durationSec: 2.06,
                status: 'ANALYZED'
              }
            ]
          }
        }
      });

      const res = await request(app)
        .post(`/api/v1/sessions/${borderSyncSession.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.verificationSummary.status, 'PASSED');
      assert.equal(res.body.verificationSummary.isZeroAligned, true);
      assert.match(res.body.verificationSummary.message, /selaras sempurna \(zero-aligned\)/i);
    });
  });

  // ==========================================
  // SECTION 3: HAPPY PATH VERIFICATION LAST
  // ==========================================
  describe('3. Happy Path Functional Verification (Last)', () => {
    let initSessionId;

    it('HP-01: harus berhasil menginisialisasi sesi dan menerbitkan Presigned Upload URL untuk tiap stem (UC-10)', async () => {
      const filesMetadata = [
        { name: '01_Kick.wav', fileName: '01_Kick.wav', size: 500000, type: 'audio/wav' },
        { name: '02_Snare.wav', fileName: '02_Snare.wav', size: 450000, type: 'audio/wav' }
      ];

      const res = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({
          title: 'Presigned S3 Session Ingestion',
          files: filesMetadata
        });

      assert.equal(res.status, 201);
      assert.ok(res.body.session);
      assert.equal(res.body.session.title, 'Presigned S3 Session Ingestion');
      assert.equal(res.body.session.status, 'UPLOADING');
      assert.ok(Array.isArray(res.body.presignedUrls));
      assert.equal(res.body.presignedUrls.length, 2);
      assert.ok(res.body.presignedUrls[0].uploadUrl);
      assert.equal(res.body.presignedUrls[0].fileName, '01_Kick.wav');
      const uploadUrl = new URL(res.body.presignedUrls[0].uploadUrl);
      assert.equal(uploadUrl.searchParams.get('X-Amz-Expires'), '3600');
      assert.equal(uploadUrl.searchParams.has('x-amz-checksum-crc32'), false);
      assert.equal(uploadUrl.searchParams.has('x-amz-sdk-checksum-algorithm'), false);
      assert.equal(res.body.presignedUrls[0].fileKey.startsWith(`sessions/${res.body.session.id}/staging/`), true);
      assert.ok(decodeURIComponent(uploadUrl.pathname).endsWith(res.body.presignedUrls[0].fileKey));

      initSessionId = res.body.session.id;

      // Verifikasi di database
      const dbTracks = await prisma.track.findMany({ where: { sessionId: initSessionId } });
      assert.equal(dbTracks.length, 2);
    });

    let directSessionId;

    it('HP-02: harus berhasil mengunggah berkas WAV multitrack langsung, streaming ke MinIO S3, dan mengekstrak metadata (UC-10)', async () => {
      const wavKick = makeWavBuffer(1.5, 48000, 1);
      const wavSnare = makeWavBuffer(1.5, 48000, 1);

      const res = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .field('title', 'Direct Multi-Stem Ingestion')
        .attach('files', wavKick, 'Direct_Kick.wav')
        .attach('files', wavSnare, 'Direct_Snare.wav');

      assert.equal(res.status, 201);
      assert.match(res.body.message, /berhasil diunggah dan disimpan ke MinIO/i);
      assert.ok(res.body.session);
      assert.equal(res.body.session.status, 'READY');
      assert.equal(res.body.session.tracks.length, 2);

      directSessionId = res.body.session.id;

      // Verifikasi durasi metadata terekstraksi
      const track1 = res.body.session.tracks[0];
      assert.ok(track1.durationSec > 1.4 && track1.durationSec < 1.6);
      assert.ok(track1.originalStorageKey.startsWith(`sessions/${directSessionId}/raw/`));
    });

    it('HP-03: harus berhasil mengekstrak berkas multitrack dari arsip ZIP dan menyimpannya ke MinIO S3 (UC-10)', async () => {
      // Buat ZIP berisi 2 stem WAV
      const zip = new AdmZip();
      zip.addFile('Stem_01_Guitar.wav', makeWavBuffer(1.2, 48000, 2));
      zip.addFile('Stem_02_Vocal.wav', makeWavBuffer(1.2, 48000, 1));
      const zipBuffer = zip.toBuffer();

      const res = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .field('title', 'ZIP Multitrack Ingestion')
        .attach('files', zipBuffer, 'multitrack_session.zip');

      assert.equal(res.status, 201);
      assert.ok(res.body.session);
      assert.equal(res.body.session.tracks.length, 2);

      const fileNames = res.body.session.tracks.map((t) => t.fileName);
      assert.ok(fileNames.includes('Stem_01_Guitar.wav'));
      assert.ok(fileNames.includes('Stem_02_Vocal.wav'));
    });

    it('HP-04: harus memverifikasi sesi zero-aligned secara utuh dan memberikan hasil PASSED (UC-11)', async () => {
      const res = await request(app)
        .post(`/api/v1/sessions/${directSessionId}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.verificationSummary.status, 'PASSED');
      assert.equal(res.body.verificationSummary.isZeroAligned, true);
      assert.equal(res.body.verificationSummary.totalTracks, 2);
      assert.ok(res.body.verificationSummary.durationDeviationSec <= 0.1);
    });

    it('HP-05: harus dapat mengambil daftar seluruh sesi pengguna dan rincian spesifik sesi (UC-09)', async () => {
      // 1. List user sessions
      const listRes = await request(app)
        .get('/api/v1/sessions')
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(listRes.status, 200);
      assert.ok(Array.isArray(listRes.body.sessions));
      assert.ok(listRes.body.sessions.length >= 2);

      // 2. Get specific session details
      const detailRes = await request(app)
        .get(`/api/v1/sessions/${directSessionId}`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.body.session.id, directSessionId);
      assert.equal(detailRes.body.session.tracks.length, 2);
    });

    it('HP-06: harus dapat mengubah judul sesi (Rename Session)', async () => {
      // 1. Valid rename
      const res = await request(app)
        .patch(`/api/v1/sessions/${directSessionId}/title`)
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'New Mixing Session Mastered' });

      assert.equal(res.status, 200);
      assert.equal(res.body.session.title, 'New Mixing Session Mastered');

      // 2. Reject empty title
      const emptyRes = await request(app)
        .patch(`/api/v1/sessions/${directSessionId}/title`)
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: '   ' });

      assert.equal(emptyRes.status, 400);
    });

    it('HP-07: harus dapat menghapus sesi multitrack beserta seluruh relasinya (Delete Session)', async () => {
      // 1. Delete session
      const res = await request(app)
        .delete(`/api/v1/sessions/${directSessionId}`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.message, 'Sesi berhasil dihapus');

      // 2. Verifikasi sesi tidak ditemukan lagi
      const checkRes = await request(app)
        .get(`/api/v1/sessions/${directSessionId}`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(checkRes.status, 404);
    });

    it('SEC-01: harus menolak ZIP bomb & zip-slip serta membersihkan seluruh berkas sementara diskStorage', async () => {
      const uploadDir = path.join(os.tmpdir(), 'polaris-uploads');
      const beforeEntries = await fs.readdir(uploadDir).catch(() => []);

      const bombZip = new AdmZip();
      bombZip.addFile('bomb.wav', makeWavBuffer(120, 48000, 1));
      const bombRes = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .attach('files', bombZip.toBuffer(), 'bomb.zip');
      assert.equal(bombRes.status, 400);

      const slipZip = new AdmZip();
      slipZip.addFile('traversal.wav', makeWavBuffer(0.1, 48000, 1));
      slipZip.getEntries()[0].entryName = '../traversal.wav';
      const slipRes = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .attach('files', slipZip.toBuffer(), 'slip.zip');
      assert.equal(slipRes.status, 400);

      await new Promise((r) => setTimeout(r, 50));
      const afterEntries = await fs.readdir(uploadDir);
      assert.equal(afterEntries.length, beforeEntries.length);

      // Multer LIMIT_FILE_COUNT (> 50 files) rejects cleanly and cleans temp dir
      const reqCount = request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`);
      const miniWav = makeWavBuffer(0.05, 48000, 1);
      for (let i = 0; i < 51; i++) {
        reqCount.attach('files', miniWav, `track-${i}.wav`);
      }
      const countRes = await reqCount;
      assert.equal(countRes.status, 400);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await fs.readdir(uploadDir)).length, beforeEntries.length);
    });

    it('HP-08: menyelesaikan direct-to-R2 presigned upload secara idempoten, memverifikasi objek S3, dan membersihkan staging', async () => {
      const filesMetadata = [
        { name: '01_Kick_Direct.wav', size: makeWavBuffer(1.0, 48000, 1).length, type: 'audio/wav' },
        { name: '02_Overheads_Direct.wav', size: makeWavBuffer(1.0, 48000, 2).length, type: 'audio/wav' },
      ];
      const initRes = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'Direct R2 Session Flow', files: filesMetadata });

      assert.equal(initRes.status, 201);
      const { session, presignedUrls } = initRes.body;
      assert.equal(session.status, 'UPLOADING');

      // Sesi UPLOADING wajib ditolak (409) oleh operasi studio sebelum finalisasi
      const earlyClassify = await request(app)
        .post(`/api/v1/sessions/${session.id}/classify`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(earlyClassify.status, 409);

      const earlyVerify = await request(app)
        .post(`/api/v1/sessions/${session.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(earlyVerify.status, 409);

      const earlyAudioSources = await request(app)
        .get(`/api/v1/sessions/${session.id}/audio-sources`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(earlyAudioSources.status, 409);

      // Pengguna lain ditolak (403) pada complete-upload
      const otherUser = await createTestUser({ email: `other-complete-${Date.now()}${TEST_EMAIL_DOMAIN}` });
      const otherToken = jwt.sign(
        { userId: otherUser.user.id, role: otherUser.user.role },
        process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
        { expiresIn: '1h' }
      );
      const foreignComplete = await request(app)
        .post(`/api/v1/sessions/${session.id}/complete-upload`)
        .set('Authorization', `Bearer ${otherToken}`);
      assert.equal(foreignComplete.status, 403);

      // Gagal complete-upload jika file staging belum ada di S3/R2
      const missingRes = await request(app)
        .post(`/api/v1/sessions/${session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(missingRes.status, 400);

      // Unggah kedua stem langsung via presigned PUT URLs ke MinIO/R2
      const buffers = [makeWavBuffer(1.0, 48000, 1), makeWavBuffer(1.0, 48000, 2)];
      for (let i = 0; i < presignedUrls.length; i++) {
        const putRes = await fetch(presignedUrls[i].uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': presignedUrls[i].contentType || 'audio/wav' },
          body: buffers[i],
        });
        assert.equal(putRes.ok, true);
      }

      // Finalisasi upload (pertama)
      const completeRes = await request(app)
        .post(`/api/v1/sessions/${session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(completeRes.status, 200);
      assert.equal(completeRes.body.session.status, 'READY');
      assert.equal(completeRes.body.session.tracks.length, 2);
      assert.equal(completeRes.body.session.sampleRate, 48000);
      assert.equal(completeRes.body.session.bitDepth, 16);

      for (const track of completeRes.body.session.tracks) {
        assert.equal(track.status, 'ANALYZED');
        assert.equal(track.originalStorageKey.startsWith(`sessions/${session.id}/raw/`), true);
        assert.ok(track.durationSec > 0.9 && track.durationSec < 1.1);
      }
      const kickTrack = completeRes.body.session.tracks.find((t) => t.fileName === '01_Kick_Direct.wav');
      const ohTrack = completeRes.body.session.tracks.find((t) => t.fileName === '02_Overheads_Direct.wav');
      assert.equal(kickTrack.isStereo, false);
      assert.equal(ohTrack.isStereo, true);

      // Pastikan staging object terhapus dan raw object eksis di MinIO
      for (const entry of presignedUrls) {
        await assert.rejects(
          () => s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: entry.fileKey })),
          (err) => err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404
        );
      }
      for (const track of completeRes.body.session.tracks) {
        const headRaw = await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: track.originalStorageKey }));
        assert.ok(Number(headRaw.ContentLength) > 44);
      }

      // Idempoten: pemanggilan kedua complete-upload tetap mengembalikan 200 READY
      const secondComplete = await request(app)
        .post(`/api/v1/sessions/${session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(secondComplete.status, 200);
      assert.equal(secondComplete.body.session.status, 'READY');

      // verify-integrity lolos setelah file benar-benar ada di object storage
      const verifyOk = await request(app)
        .post(`/api/v1/sessions/${session.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(verifyOk.status, 200);
      assert.equal(verifyOk.body.verificationSummary.status, 'PASSED');

      // Hapus objek raw dari MinIO -> verify-integrity wajib menolak
      await s3Client.send(new DeleteObjectCommand({
        Bucket: BUCKET_NAME,
        Key: completeRes.body.session.tracks[0].originalStorageKey
      }));
      const verifyMissingObj = await request(app)
        .post(`/api/v1/sessions/${session.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(verifyMissingObj.status, 400);

      // Buat sesi UPLOADING dengan staging object lalu hapus -> staging object ikut terhapus
      const abandonedInit = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'Abandoned Upload Cleanup', files: [filesMetadata[0]] });
      const abandonedEntry = abandonedInit.body.presignedUrls[0];
      await fetch(abandonedEntry.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: makeWavBuffer(0.25, 48000, 1),
      });
      const delRes = await request(app)
        .delete(`/api/v1/sessions/${abandonedInit.body.session.id}`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(delRes.status, 200);
      await assert.rejects(
        () => s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: abandonedEntry.fileKey })),
        (err) => err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404
      );

      // Corrupt file di staging menolak finalisasi (400) tanpa menandai READY
      const corruptInit = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'Corrupt Staged WAV', files: [{ name: 'corrupt.wav', size: 128, type: 'audio/wav' }] });
      await fetch(corruptInit.body.presignedUrls[0].uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: Buffer.from('not-a-valid-audio-header-payload'),
      });
      const corruptComplete = await request(app)
        .post(`/api/v1/sessions/${corruptInit.body.session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(corruptComplete.status, 400);
      await request(app)
        .delete(`/api/v1/sessions/${corruptInit.body.session.id}`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      // Zero-duration WAV ditolak (400)
      const zeroDurInit = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'Zero Duration WAV', files: [{ name: 'zero.wav', size: 44, type: 'audio/wav' }] });
      await fetch(zeroDurInit.body.presignedUrls[0].uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: makeWavBuffer(0, 48000, 1),
      });
      const zeroDurComplete = await request(app)
        .post(`/api/v1/sessions/${zeroDurInit.body.session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(zeroDurComplete.status, 400);
      await request(app)
        .delete(`/api/v1/sessions/${zeroDurInit.body.session.id}`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      // Non-WAV AIFF dengan type kosong berhasil melalui complete-upload & memakai Content-Type audio/aiff
      const aiffBuf = makeAiffBuffer(0.25, 48000, 1);
      const aiffInit = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ title: 'AIFF Empty Type Session', files: [{ name: 'lead_vocal.aiff', size: aiffBuf.length, type: '' }] });
      assert.equal(aiffInit.status, 201);
      assert.equal(aiffInit.body.presignedUrls[0].contentType, 'audio/aiff');
      const aiffPut = await fetch(aiffInit.body.presignedUrls[0].uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/aiff' },
        body: aiffBuf,
      });
      assert.equal(aiffPut.ok, true);
      const aiffComplete = await request(app)
        .post(`/api/v1/sessions/${aiffInit.body.session.id}/complete-upload`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(aiffComplete.status, 200);
      assert.equal(aiffComplete.body.session.status, 'READY');
      assert.ok(aiffComplete.body.session.tracks[0].durationSec > 0.2);

      // Sesi READY dengan Track PENDING (pola Workbench send-to-session) harus lolos verify-integrity bila objek raw ada
      const workbenchHandoffSession = await prisma.session.create({
        data: {
          userId: userFixture.user.id,
          title: 'Workbench Handoff Session',
          status: 'READY',
          tracks: {
            create: [{
              fileName: 'vocals.wav',
              originalStorageKey: aiffComplete.body.session.tracks[0].originalStorageKey,
              durationSec: 0.25,
              status: 'PENDING',
            }]
          }
        }
      });
      const handoffVerify = await request(app)
        .post(`/api/v1/sessions/${workbenchHandoffSession.id}/verify-integrity`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(handoffVerify.status, 200);
      assert.equal(handoffVerify.body.verificationSummary.status, 'PASSED');

      await request(app)
        .delete(`/api/v1/sessions/${aiffInit.body.session.id}`)
        .set('Authorization', `Bearer ${userJwtToken}`);
    });
  });
});
