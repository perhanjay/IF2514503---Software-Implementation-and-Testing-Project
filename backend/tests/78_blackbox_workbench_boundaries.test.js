import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../src/app.js';
import { getJwtSecret } from '../src/config/jwt.js';
import prisma from '../src/config/prisma.js';
import redis, { isRedisReady } from '../src/config/redis.js';
import { BUCKET_NAME, ensureBucketExists, s3Client, s3PublicClient } from '../src/config/s3.js';
import { createTestUser } from './helpers/testDb.js';

const WORKBENCH = '/api/v1/workbench';
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const validUpload = { fileName: 'tone.wav', size: 1024, contentType: 'audio/wav' };
const validRegions = [{ name: 'clip', startSec: 0, endSec: 0.1 }];

function oneSecondWav24() {
  const sampleRate = 48000;
  const frameBytes = 3;
  const dataBytes = sampleRate * frameBytes;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // Mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * frameBytes, 28);
  wav.writeUInt16LE(frameBytes, 32);
  wav.writeUInt16LE(24, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < sampleRate; frame += 1) {
    const sample = Math.round(2000000 * Math.sin(2 * Math.PI * 440 * frame / sampleRate));
    wav.writeIntLE(sample, 44 + frame * frameBytes, frameBytes);
  }
  return wav;
}

function parseBinary(response, callback) {
  const chunks = [];
  response.on('data', chunk => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
}

async function expectRejection(call, status, message, excludedFields = []) {
  const response = await call.expect(status).expect('Content-Type', /application\/json/);
  assert.match(response.body.error, message);
  assert.equal(response.headers['content-disposition'], undefined);
  for (const field of excludedFields) {
    assert.equal(Object.hasOwn(response.body, field), false, `Unexpected ${field} in error response`);
  }
}

async function expectWallet(actor, balance = actor.balance, expectedTransactions = []) {
  const { body } = await request(app).get('/api/v1/wallet/details').auth(actor.token, { type: 'bearer' }).expect(200);
  assert.equal(body.balance, balance);
  assert.deepEqual(
    body.transactions.map(({ amount, type, referenceId }) => ({ amount, type, referenceId })),
    expectedTransactions
  );
}

function storeAudio(key, bytes) {
  return s3Client.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: key, Body: bytes, ContentType: 'audio/wav' }));
}

describe('Black-box Workbench API boundaries', () => {
  const actorIds = [];
  const manifestKeys = [];
  const wav = oneSecondWav24();
  let owner;
  let otherEngineer;
  let admin;
  let stagedAudio;
  let emptyAudio;
  let corruptAudio;
  let missingAudio;
  let exportAudio;
  let splitZipId;
  let missingZipAudioId;

  async function createActor(name, balance, role = 'AUDIO_ENGINEER') {
    const { user } = await createTestUser({ name, balance, role });
    actorIds.push(user.id);
    return {
      balance,
      id: user.id,
      scope: `workbench/${user.id}/`,
      token: jwt.sign({ userId: user.id, role: user.role }, getJwtSecret(), { expiresIn: '1h' })
    };
  }

  async function listKeys(prefix) {
    const { Contents = [] } = await s3Client.send(new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: prefix }));
    return Contents.map(({ Key }) => Key);
  }

  async function seedZipManifest(storageKey) {
    const splitId = randomUUID();
    const redisKey = `workbench:split:${splitId}`;
    manifestKeys.push(redisKey);
    await redis.set(redisKey, JSON.stringify({
      splitId,
      userId: owner.id,
      sourceFileName: 'Export Fixture.wav',
      assets: [{ name: 'tone', fileName: 'tone.wav', storageKey }]
    }), 'EX', 3600);
    return splitId;
  }

  before(async () => {
    await ensureBucketExists();
    assert.equal(await isRedisReady(), true);
    owner = await createActor('Workbench Boundary Owner', 10);
    otherEngineer = await createActor('Workbench Boundary Second Engineer', 2);
    admin = await createActor('Workbench Boundary Admin', 10, 'ADMIN');
    stagedAudio = `${owner.scope}staging/tone.wav`;
    emptyAudio = `${owner.scope}staging/empty.wav`;
    corruptAudio = `${owner.scope}staging/corrupt.wav`;
    missingAudio = `${owner.scope}staging/absent.wav`;
    exportAudio = `${owner.scope}assets/tone.wav`;
    await Promise.all([
      storeAudio(stagedAudio, wav),
      storeAudio(emptyAudio, Buffer.alloc(0)),
      storeAudio(corruptAudio, Buffer.from('No audio here')),
      storeAudio(exportAudio, wav)
    ]);
    [splitZipId, missingZipAudioId] = await Promise.all([
      seedZipManifest(exportAudio),
      seedZipManifest(`${owner.scope}assets/absent.wav`)
    ]);
  });

  after(async () => {
    try {
      if (manifestKeys.length > 0) await redis.del(...manifestKeys);
      for (const id of actorIds) {
        const keys = await listKeys(`workbench/${id}/`);
        if (keys.length > 0) {
          await s3Client.send(new DeleteObjectsCommand({
            Bucket: BUCKET_NAME,
            Delete: { Objects: keys.map(Key => ({ Key })) }
          }));
        }
      }
    } finally {
      await prisma.user.deleteMany({ where: { id: { in: actorIds } } });
      await prisma.$disconnect();
      if (redis.status === 'ready' || redis.status === 'connecting') await redis.quit();
      s3Client.destroy();
      s3PublicClient.destroy();
    }
  });

  describe('POST /upload-init', () => {
    const noUpload = ['uploadId', 'storageKey', 'uploadUrl'];

    it('rejects a signed-out caller with valid metadata (401)', async () => {
      await expectRejection(request(app).post(`${WORKBENCH}/upload-init`).send(validUpload), 401, /token/i, noUpload);
    });

    it('rejects an administrator with valid metadata (403)', async () => {
      const call = request(app).post(`${WORKBENCH}/upload-init`).auth(admin.token, { type: 'bearer' }).send(validUpload);
      await expectRejection(call, 403, /administrator/i, noUpload);
      await expectWallet(admin);
    });

    for (const [label, metadata, error] of [
      ['audio MIME with an unsupported extension', { fileName: 'tone.aiff' }, /format berkas/i],
      ['supported extension with a non-audio MIME', { contentType: 'text/plain' }, /format berkas/i],
      ['a zero-byte declaration', { size: 0 }, /ukuran.*tidak valid/i],
      ['one byte above 100 MiB', { size: MAX_UPLOAD_BYTES + 1 }, /100 MB/i]
    ]) {
      it(`rejects ${label} (400) without issuing an upload or charging tokens`, async () => {
        const call = request(app).post(`${WORKBENCH}/upload-init`).auth(owner.token, { type: 'bearer' })
          .send({ ...validUpload, ...metadata });
        await expectRejection(call, 400, error, noUpload);
        await expectWallet(owner);
      });
    }

    it('issues distinct owner-scoped URLs at exactly 1 byte and 100 MiB without uploading or charging', async () => {
      const keys = [];
      for (const size of [1, MAX_UPLOAD_BYTES]) {
        const { body } = await request(app).post(`${WORKBENCH}/upload-init`).auth(owner.token, { type: 'bearer' })
          .send({ fileName: 'Test Tone.WAV', size, contentType: 'application/octet-stream' }).expect(200);
        assert.match(body.uploadId, /^[0-9a-f-]{36}$/i);
        assert.equal(body.storageKey, `${owner.scope}staging/${body.uploadId}-Test_Tone.WAV`);
        assert.equal(body.contentType, 'application/octet-stream');
        const uploadUrl = new URL(body.uploadUrl);
        assert.ok(uploadUrl.pathname.endsWith(`/${body.storageKey}`));
        assert.equal(uploadUrl.searchParams.get('X-Amz-Expires'), '3600');
        assert.ok(uploadUrl.searchParams.get('X-Amz-Signature'));
        keys.push(body.storageKey);
      }
      assert.equal(new Set(keys).size, 2);
      const stagedKeys = await listKeys(`${owner.scope}staging/`);
      assert.ok(keys.every(key => !stagedKeys.includes(key)));
      await expectWallet(owner);
    });
  });

  describe('POST /split', () => {
    const noResult = ['splitId', 'assets', 'tokensCharged'];

    for (const [label, stagedKey, payload, error] of [
      ['a staged object that was never uploaded', () => missingAudio, {}, /belum selesai diunggah/i],
      ['a staged object with zero bytes', () => emptyAudio, {}, /0 byte/i],
      ['a staged object containing non-audio bytes', () => corruptAudio, {}, /rusak|format tidak didukung/i],
      ['a 9.9 ms clip immediately below the 10 ms minimum', () => stagedAudio,
        { regions: [{ name: 'short', startSec: 0, endSec: 0.0099 }] }, /minimal 0\.01 detik/i],
      ['a fade just above 100 ms', () => stagedAudio, { fadeMs: 100.01 }, /fadeMs.*0 hingga 100/i]
    ]) {
      it(`rejects ${label} (400) before charging or writing split results`, async () => {
        const objectsBefore = await listKeys(owner.scope);
        const call = request(app).post(`${WORKBENCH}/split`).auth(owner.token, { type: 'bearer' })
          .send({ sourceStorageKey: stagedKey(), regions: validRegions, ...payload });
        await expectRejection(call, 400, error, noResult);
        await expectWallet(owner);
        assert.deepEqual(await listKeys(owner.scope), objectsBefore);
      });
    }

    it('rejects a valid split request when the wallet is one token short (402)', async () => {
      const sourceStorageKey = `${otherEngineer.scope}staging/tone.wav`;
      await storeAudio(sourceStorageKey, wav);
      const call = request(app).post(`${WORKBENCH}/split`).auth(otherEngineer.token, { type: 'bearer' })
        .send({ sourceStorageKey, regions: validRegions });
      await expectRejection(call, 402, /saldo token tidak mencukupi/i, noResult);
      assert.deepEqual(await listKeys(otherEngineer.scope), [sourceStorageKey]);
      await expectWallet(otherEngineer);
    });

    it('accepts a 10 ms clip, the exact file end, a 100 ms fade and the exact token balance (200)', async () => {
      const payer = await createActor('Workbench Boundary Exact Balance', 3);
      const sourceStorageKey = `${payer.scope}staging/tone.wav`;
      await storeAudio(sourceStorageKey, wav);
      const { body } = await request(app).post(`${WORKBENCH}/split`).auth(payer.token, { type: 'bearer' }).send({
        sourceStorageKey,
        fadeMs: 100,
        regions: [{ name: 'first', startSec: 0, endSec: 0.01 }, { name: 'last', startSec: 0.5, endSec: 1 }]
      }).expect(200);
      assert.ok(body.splitId);
      manifestKeys.push(`workbench:split:${body.splitId}`);
      assert.equal(body.fadeMs, 100);
      assert.equal(body.totalAssets, 2);
      assert.deepEqual(body.assets.map(({ name, durationSec }) => [name, durationSec]), [['first', 0.01], ['last', 0.5]]);
      assert.equal(body.tokensCharged, 3);
      assert.equal(body.walletBalance, 0);
      const storedKeys = await listKeys(payer.scope);
      for (const asset of body.assets) {
        assert.ok(storedKeys.includes(asset.storageKey));
        assert.ok(new URL(asset.audioUrl).searchParams.get('X-Amz-Signature'));
      }
      assert.ok(!storedKeys.includes(sourceStorageKey));
      await expectWallet(payer, 0, [{ amount: -3, type: 'DEDUCTION', referenceId: body.splitId }]);
    });
  });

  describe('GET /export', () => {
    for (const [label, caller, query, status, error] of [
      ['a missing storage key', () => owner, () => ({}), 403, /akses ditolak/i],
      ['an existing audio object owned by another engineer', () => otherEngineer, () => ({ storageKey: exportAudio }), 403, /akses ditolak/i],
      ['an unsupported output format', () => owner, () => ({ storageKey: exportAudio, format: 'aac' }), 400, /format unduhan/i],
      ['an owned WAV that is absent from storage', () => owner, () => ({ storageKey: missingAudio, format: 'wav24' }), 404, /tidak ditemukan/i]
    ]) {
      it(`rejects ${label} (${status}) without an attachment or charge`, async () => {
        const actor = caller();
        const call = request(app).get(`${WORKBENCH}/export`).auth(actor.token, { type: 'bearer' }).query(query());
        await expectRejection(call, status, error);
        await expectWallet(actor);
      });
    }

    it('accepts a case and whitespace variation of wav24 and sends the exact WAV under a safe filename (200)', async () => {
      const response = await request(app).get(`${WORKBENCH}/export`).auth(owner.token, { type: 'bearer' })
        .query({ storageKey: exportAudio, format: ' WAV24 ', fileName: 'Hit Take.wav' }).buffer(true).parse(parseBinary)
        .expect(200).expect('Content-Type', /audio\/wav/).expect('Content-Disposition', 'attachment; filename="Hit_Take.wav"');
      assert.deepEqual(response.body, wav);
      await expectWallet(owner);
    });
  });

  describe('GET /splits/:splitId/download-zip', () => {
    for (const [label, caller, splitId, format, status, error] of [
      ['an unknown valid UUID', () => owner, () => randomUUID(), 'wav24', 404, /manifest.*tidak ditemukan/i],
      ['another engineer requesting a real manifest', () => otherEngineer, () => splitZipId, 'wav24', 403, /bukan pemilik/i],
      ['an unsupported export preset', () => owner, () => splitZipId, 'flac16', 400, /format unduhan/i],
      ['a manifest whose first WAV is missing from storage', () => owner, () => missingZipAudioId, 'wav24', 404, /berkas.*tidak ditemukan/i]
    ]) {
      it(`returns JSON for ${label} (${status}) without opening a download`, async () => {
        const actor = caller();
        const call = request(app).get(`${WORKBENCH}/splits/${splitId()}/download-zip`)
          .auth(actor.token, { type: 'bearer' }).query({ format });
        await expectRejection(call, status, error);
        await expectWallet(actor);
      });
    }

    it('streams a valid ZIP for a one-asset manifest and preserves the WAV bytes (200)', async () => {
      const response = await request(app).get(`${WORKBENCH}/splits/${splitZipId}/download-zip`)
        .auth(owner.token, { type: 'bearer' }).query({ format: 'wav24' }).buffer(true).parse(parseBinary)
        .expect(200).expect('Content-Type', /application\/zip/)
        .expect('Content-Disposition', 'attachment; filename="Polaris_Workbench_Export_Fixture_Assets.zip"');
      const entries = new AdmZip(response.body).getEntries();
      assert.deepEqual(entries.map(entry => entry.entryName), ['tone.wav']);
      assert.deepEqual(entries[0].getData(), wav);
      await expectWallet(owner);
    });
  });
});
