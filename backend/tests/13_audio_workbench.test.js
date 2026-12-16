import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import AdmZip from 'adm-zip';
import { parseBuffer } from 'music-metadata';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import redis, { isRedisReady } from '../src/config/redis.js';
import { s3Client, BUCKET_NAME, ensureBucketExists } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { enqueueSeparationTask } from '../src/services/workbenchService.js';
import { spawnPythonWorker } from '../src/services/pythonWorkerClient.js';
import { createTestUser, cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

function makeWavBuffer({
  sampleRate = 48000,
  durationSec = 1.0,
  leadSilenceSec = 0,
  tailSilenceSec = 0,
  freq = 440,
  amp = 0.5,
  channels = 2
} = {}) {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const leadSamples = Math.floor(leadSilenceSec * sampleRate);
  const tailSamples = Math.floor(tailSilenceSec * sampleRate);
  const activeEnd = Math.max(leadSamples, totalSamples - tailSamples);
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = totalSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34);

  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < totalSamples; i++) {
    let sampleFloat = 0;
    if (i >= leadSamples && i < activeEnd && amp > 0) {
      sampleFloat = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    }
    const sampleInt = Math.max(-32768, Math.min(32767, Math.round(sampleFloat * 32767)));
    for (let ch = 0; ch < channels; ch++) {
      buffer.writeInt16LE(sampleInt, offset);
      offset += 2;
    }
  }

  return buffer;
}

function makeMultiBurstWavBuffer({
  sampleRate = 48000,
  durationSec = 2.0,
  bursts = [
    { startSec: 0.2, endSec: 0.7, freq: 440 },
    { startSec: 1.2, endSec: 1.7, freq: 660 }
  ],
  amp = 0.6,
  channels = 2
} = {}) {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = totalSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34);

  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const active = bursts.find((b) => t >= b.startSec && t < b.endSec);
    const sampleFloat = active ? amp * Math.sin(2 * Math.PI * active.freq * t) : 0;
    const sampleInt = Math.max(-32768, Math.min(32767, Math.round(sampleFloat * 32767)));
    for (let ch = 0; ch < channels; ch++) {
      buffer.writeInt16LE(sampleInt, offset);
      offset += 2;
    }
  }

  return buffer;
}

async function pollJobUntilDone(token, jobId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/v1/workbench/jobs/${jobId}`)
      .set('Authorization', `Bearer ${token}`);

    assert.equal(res.status, 200);
    if (res.body.status === 'COMPLETED' || res.body.status === 'FAILED') {
      return res.body;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for workbench job ${jobId}`);
}

const binaryParser = (res, callback) => {
  res.setEncoding('binary');
  let data = '';
  res.on('data', (chunk) => {
    data += chunk;
  });
  res.on('end', () => {
    callback(null, Buffer.from(data, 'binary'));
  });
};

describe('Audio Workbench API (Stem Separator, Asset Splitter, & Session Bridge)', () => {
  let userA;
  let userB;
  let adminUser;
  let tokenA;
  let tokenB;
  let adminToken;
  const createdJobIds = [];
  const createdSplitIds = [];

  before(async () => {
    process.env.POLARIS_FAST_STEM_MODE = '1';
    await cleanupTestData();
    await ensureBucketExists();
    await isRedisReady();

    const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';

    userA = await createTestUser({
      name: 'Workbench Engineer A',
      email: `wb-eng-a-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      balance: 50
    });
    tokenA = jwt.sign({ userId: userA.user.id, role: userA.user.role }, secret, { expiresIn: '1d' });

    userB = await createTestUser({
      name: 'Workbench Engineer B',
      email: `wb-eng-b-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      balance: 50
    });
    tokenB = jwt.sign({ userId: userB.user.id, role: userB.user.role }, secret, { expiresIn: '1d' });

    adminUser = await createTestUser({
      name: 'Workbench Admin',
      email: `wb-admin-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      role: 'ADMIN'
    });
    adminToken = jwt.sign({ userId: adminUser.user.id, role: adminUser.user.role }, secret, { expiresIn: '1d' });
  });

  after(async () => {
    for (const jobId of createdJobIds) {
      try {
        await redis.del(`workbench:job:${jobId}`);
      } catch {
        // Ignore cleanup errors
      }
    }
    for (const splitId of createdSplitIds) {
      try {
        await redis.del(`workbench:split:${splitId}`);
      } catch {
        // Ignore cleanup errors
      }
    }
    await cleanupTestData();
    if (redis.status === 'ready' || redis.status === 'connecting') {
      await redis.quit();
    }
    await prisma.$disconnect();
    s3Client.destroy();
  });

  describe('1. Auth & Role Guards', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res1 = await request(app).post('/api/v1/workbench/separate');
      assert.equal(res1.status, 401);

      const res2 = await request(app).get('/api/v1/workbench/jobs/00000000-0000-0000-0000-000000000000');
      assert.equal(res2.status, 401);

      const res3 = await request(app).post('/api/v1/workbench/split').send({});
      assert.equal(res3.status, 401);

      const res4 = await request(app).get('/api/v1/workbench/splits/00000000-0000-0000-0000-000000000000/download-zip');
      assert.equal(res4.status, 401);
    });

    it('rejects ADMIN role requests with 403', async () => {
      const wav = makeWavBuffer({ durationSec: 0.5 });

      const res1 = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('audio', wav, 'admin_test.wav');
      assert.equal(res1.status, 403);

      const res2 = await request(app)
        .get('/api/v1/workbench/jobs/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(res2.status, 403);

      const res3 = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${adminToken}`)
        .field('regions', JSON.stringify([{ name: 'part_1', startSec: 0, endSec: 0.3 }]))
        .attach('audio', wav, 'admin_split.wav');
      assert.equal(res3.status, 403);

      const res4 = await request(app)
        .get('/api/v1/workbench/splits/00000000-0000-0000-0000-000000000000/download-zip')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(res4.status, 403);
    });
  });

  describe('1a. Redis availability handling', () => {
    it('returns 503 for a valid job lookup while the Redis client is disconnected', async () => {
      assert.equal(redis.status, 'ready');
      const disconnected = new Promise((resolve) => redis.once('end', resolve));
      redis.disconnect();

      try {
        await disconnected;
        assert.equal(redis.status, 'end');
        const res = await request(app)
          .get('/api/v1/workbench/jobs/00000000-0000-0000-0000-000000000000')
          .set('Authorization', `Bearer ${tokenA}`);

        assert.equal(res.status, 503);
        assert.match(res.body.error, /Redis tidak tersedia/i);
      } finally {
        if (redis.status !== 'ready') await redis.connect();
        assert.equal(await isRedisReady(), true);
      }
    });
  });

  describe('2. Input & Resource Validation (404 & 400)', () => {
    it('returns 404 JSON cleanly for invalid or non-existent jobId and splitId', async () => {
      const resInvalid = await request(app)
        .get('/api/v1/workbench/jobs/not-a-uuid')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resInvalid.status, 404);
      assert.ok(resInvalid.body.error);

      const resMissing = await request(app)
        .get('/api/v1/workbench/jobs/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resMissing.status, 404);
      assert.ok(resMissing.body.error);

      const resSplitInvalid = await request(app)
        .get('/api/v1/workbench/splits/not-a-uuid/download-zip')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resSplitInvalid.status, 404);
      assert.ok(resSplitInvalid.body.error);

      const resSplitMissing = await request(app)
        .get('/api/v1/workbench/splits/00000000-0000-0000-0000-000000000000/download-zip')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resSplitMissing.status, 404);
      assert.ok(resSplitMissing.body.error);
    });

    it('rejects empty, unsupported, and corrupt uploads with 400', async () => {
      const resNoFile = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resNoFile.status, 400);

      const resEmpty = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', Buffer.alloc(0), 'empty.wav');
      assert.equal(resEmpty.status, 400);

      const resUnsupported = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', Buffer.from('hello world'), 'notes.txt');
      assert.equal(resUnsupported.status, 400);

      const resCorruptSep = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', Buffer.from('not-a-real-wav-payload'), 'corrupt.wav');
      assert.equal(resCorruptSep.status, 400);

      const resCorruptSplit = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([{ name: 'part_1', startSec: 0, endSec: 0.3 }]))
        .attach('audio', Buffer.from('not-a-real-wav-payload'), 'corrupt.wav');
      assert.equal(resCorruptSplit.status, 400);

      const resZeroDuration = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', makeWavBuffer({ durationSec: 0 }), 'zero_duration.wav');
      assert.equal(resZeroDuration.status, 400);

      const oversizedBuf = Buffer.alloc(100 * 1024 * 1024 + 1);
      const resOversized = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', oversizedBuf, 'oversized.wav');
      assert.equal(resOversized.status, 400);
      assert.match(resOversized.body.error, /100 MB/i);
    });
  });

  describe('3. Standalone Multi-Region Asset Splitter', () => {
    let standaloneSplitId;

    it('rejects invalid split regions and fadeMs bounds with 400 before invoking worker', async () => {
      const wav = makeWavBuffer({ sampleRate: 48000, durationSec: 1.5, freq: 440, amp: 0.5 });

      const resMissingRegions = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('audio', wav, 'missing_regions.wav');
      assert.equal(resMissingRegions.status, 400);

      const resEmptyRegions = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([]))
        .attach('audio', wav, 'empty_regions.wav');
      assert.equal(resEmptyRegions.status, 400);

      const resMalformedRegions = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', '{invalid-json')
        .attach('audio', wav, 'malformed_regions.wav');
      assert.equal(resMalformedRegions.status, 400);
      assert.match(resMalformedRegions.body.error, /JSON/i);

      const resObjectRegion = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([[]]))
        .attach('audio', wav, 'object_region.wav');
      assert.equal(resObjectRegion.status, 400);
      assert.match(resObjectRegion.body.error, /Region ke-1 tidak valid/i);

      const tooManyRegions = Array.from({ length: 101 }, (_, idx) => ({
        name: `sfx_${idx + 1}`,
        startSec: 0,
        endSec: 0.5
      }));
      const resTooMany = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify(tooManyRegions))
        .attach('audio', wav, 'too_many_regions.wav');
      assert.equal(resTooMany.status, 400);

      const resInverted = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([{ name: 'bad', startSec: 0.9, endSec: 0.4 }]))
        .attach('audio', wav, 'inverted_bounds.wav');
      assert.equal(resInverted.status, 400);

      const resTooShort = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([{ name: 'tiny', startSec: 0.2, endSec: 0.205 }]))
        .attach('audio', wav, 'too_short.wav');
      assert.equal(resTooShort.status, 400);

      const resBadFade = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('fadeMs', '150')
        .field('regions', JSON.stringify([{ name: 'ok', startSec: 0.1, endSec: 0.6 }]))
        .attach('audio', wav, 'bad_fade.wav');
      assert.equal(resBadFade.status, 400);

      const resNegativeFade = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('fadeMs', '-5')
        .field('regions', JSON.stringify([{ name: 'ok', startSec: 0.1, endSec: 0.6 }]))
        .attach('audio', wav, 'neg_fade.wav');
      assert.equal(resNegativeFade.status, 400);

      const resWhitespaceFade = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('fadeMs', '   ')
        .field('regions', JSON.stringify([{ name: 'ok', startSec: 0.1, endSec: 0.6 }]))
        .attach('audio', wav, 'whitespace_fade.wav');
      assert.equal(resWhitespaceFade.status, 400);

      const resArrayFade = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          fadeMs: [],
          regions: [{ name: 'ok', startSec: 0.1, endSec: 0.6 }]
        });
      assert.equal(resArrayFade.status, 400);

      const resArrayBound = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          fadeMs: 15,
          regions: [{ name: 'bad_array', startSec: [], endSec: 0.6 }]
        });
      assert.equal(resArrayBound.status, 400);

      const resWhitespaceBound = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          fadeMs: 15,
          regions: [{ name: 'bad_ws', startSec: 0.1, endSec: '   ' }]
        });
      assert.equal(resWhitespaceBound.status, 400);

      const resObjectBound = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          fadeMs: 15,
          regions: [{ name: 'bad_obj', startSec: {}, endSec: 0.6 }]
        });
      assert.equal(resObjectBound.status, 400);
    });

    it('splits standalone WAV into named S3 assets with presigned audioUrls', async () => {
      const multiBurstWav = makeMultiBurstWavBuffer({
        sampleRate: 48000,
        durationSec: 2.0,
        bursts: [
          { startSec: 0.2, endSec: 0.7, freq: 440 },
          { startSec: 1.2, endSec: 1.7, freq: 660 }
        ]
      });

      const regions = [
        { name: 'sfx_hit', startSec: 0.2, endSec: 0.7 },
        { name: 'sfx_jump', startSec: 1.2, endSec: 1.7 }
      ];

      const res = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('fadeMs', '15')
        .field('regions', JSON.stringify(regions))
        .attach('audio', multiBurstWav, 'sfx_pack.wav');

      assert.equal(res.status, 200);
      assert.ok(res.body.splitId);
      assert.match(res.body.splitId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      standaloneSplitId = res.body.splitId;
      createdSplitIds.push(standaloneSplitId);

      assert.equal(res.body.sourceFileName, 'sfx_pack.wav');
      assert.equal(res.body.sourceFormat?.container, 'wav');
      assert.equal(res.body.fadeMs, 15);
      assert.equal(res.body.totalAssets, 2);
      assert.equal(res.body.assets.length, 2);

      assert.deepEqual(
        res.body.assets.map((a) => a.name),
        ['sfx_hit', 'sfx_jump']
      );
      assert.deepEqual(
        res.body.assets.map((a) => a.fileName),
        ['sfx_hit.flac', 'sfx_jump.flac']
      );
      assert.notEqual(res.body.assets[0].audioUrl, res.body.assets[1].audioUrl);

      for (const asset of res.body.assets) {
        assert.ok(asset.storageKey.startsWith(`workbench/${userA.user.id}/split-${standaloneSplitId}/`));
        assert.match(asset.audioUrl, /X-Amz-Signature=/);
        assert.match(asset.previewAudioUrl, /X-Amz-Signature=/);
        const audioUrl = new URL(asset.audioUrl);
        assert.equal(audioUrl.searchParams.get('X-Amz-Expires'), '7200');
        assert.ok(decodeURIComponent(audioUrl.pathname).endsWith(asset.storageKey));
        assert.ok(Math.abs(asset.durationSec - 0.5) < 0.02);

        const head = await s3Client.send(
          new HeadObjectCommand({
            Bucket: BUCKET_NAME,
            Key: asset.storageKey
          })
        );
        assert.ok(head.ContentLength > 44);
      }
    });

    it('detects MP3 source format and retains its measured bitrate during upload', async () => {
      const mp3Fixture = await fs.readFile(new URL('./fixtures/workbench-tone.mp3', import.meta.url));
      const res = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([{ name: 'mp3_excerpt', startSec: 0.05, endSec: 0.4 }]))
        .attach('audio', mp3Fixture, 'workbench-tone.mp3');

      assert.equal(res.status, 200);
      assert.ok(res.body.splitId);
      createdSplitIds.push(res.body.splitId);
      assert.deepEqual(res.body.sourceFormat, {
        container: 'mp3',
        targetFormat: 'mp3',
        bitrateKbps: 192
      });
      assert.equal(res.body.assets.length, 1);
      assert.equal(res.body.assets[0].name, 'mp3_excerpt');
    });

    it('clamps a below-minimum MP3 source bitrate to 192 kbps', async () => {
      const mp3Fixture = await fs.readFile(new URL('./fixtures/workbench-tone-128.mp3', import.meta.url));
      const res = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .field('regions', JSON.stringify([{ name: 'mp3_floor_excerpt', startSec: 0.05, endSec: 0.4 }]))
        .attach('audio', mp3Fixture, 'workbench-tone-128.mp3');

      assert.equal(res.status, 200);
      assert.ok(res.body.splitId);
      createdSplitIds.push(res.body.splitId);
      assert.deepEqual(res.body.sourceFormat, {
        container: 'mp3',
        targetFormat: 'mp3',
        bitrateKbps: 192
      });
      assert.equal(res.body.assets[0].name, 'mp3_floor_excerpt');

      const exportRes = await request(app)
        .get(`/api/v1/workbench/splits/${res.body.splitId}/download-zip?format=auto`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(exportRes.status, 200);
      const exportedEntries = new AdmZip(exportRes.body).getEntries();
      assert.equal(exportedEntries.length, 1);
      const exportedMetadata = await parseBuffer(exportedEntries[0].getData(), 'audio/mpeg');
      assert.equal(Math.round(exportedMetadata.format.bitrate / 1000), 192);
    });

    it('downloads split assets ZIP in wav24, flac24, and mp3_320 and enforces validation & Anti-IDOR', async () => {
      const resWavZip = await request(app)
        .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip?format=wav24`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resWavZip.status, 200);
      assert.match(resWavZip.headers['content-type'], /application\/zip/);
      const wavNames = new AdmZip(resWavZip.body)
        .getEntries()
        .map((e) => e.entryName)
        .sort();
      assert.deepEqual(wavNames, ['sfx_hit.wav', 'sfx_jump.wav']);

      const resFlacZip = await request(app)
        .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip?format=flac24`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resFlacZip.status, 200);
      const flacNames = new AdmZip(resFlacZip.body)
        .getEntries()
        .map((e) => e.entryName)
        .sort();
      assert.deepEqual(flacNames, ['sfx_hit.flac', 'sfx_jump.flac']);

      const resMp3Zip = await request(app)
        .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip?format=mp3_320`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resMp3Zip.status, 200);
      const mp3Names = new AdmZip(resMp3Zip.body)
        .getEntries()
        .map((e) => e.entryName)
        .sort();
      assert.deepEqual(mp3Names, ['sfx_hit.mp3', 'sfx_jump.mp3']);

      const splitRedisKey = `workbench:split:${standaloneSplitId}`;
      const originalSplitRecord = JSON.parse(await redis.get(splitRedisKey));
      await redis.set(
        splitRedisKey,
        JSON.stringify({ ...originalSplitRecord, sourceFormat: { container: 'unknown', targetFormat: 'unsupported' } }),
        'EX',
        86400
      );
      try {
        const resAutoFallback = await request(app)
          .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip?format=auto`)
          .set('Authorization', `Bearer ${tokenA}`)
          .parse(binaryParser)
          .buffer(true);
        assert.equal(resAutoFallback.status, 200);
        const fallbackEntries = new AdmZip(resAutoFallback.body).getEntries();
        assert.deepEqual(fallbackEntries.map((entry) => entry.entryName).sort(), ['sfx_hit.flac', 'sfx_jump.flac']);
        const fallbackMetadata = await parseBuffer(fallbackEntries[0].getData(), 'audio/flac');
        assert.equal(fallbackMetadata.format.container, 'FLAC');
      } finally {
        await redis.set(splitRedisKey, JSON.stringify(originalSplitRecord), 'EX', 86400);
      }

      const resBadFmt = await request(app)
        .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip?format=ogg_bad`)
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resBadFmt.status, 400);

      const resIdor = await request(app)
        .get(`/api/v1/workbench/splits/${standaloneSplitId}/download-zip`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resIdor.status, 403);

      const resMissing = await request(app)
        .get('/api/v1/workbench/splits/00000000-0000-0000-0000-000000000000/download-zip')
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resMissing.status, 404);
    });
  });

  describe('4. Full Separation, Concurrency Queue, Anti-IDOR, Stem Split, ZIP, & Send-to-Session', () => {
    let job1Id;
    let job2Id;

    it('queues simultaneous POST /separate jobs cleanly (concurrency=1) and completes both with 4 stems', async () => {
      const mixWithSilence = makeWavBuffer({
        sampleRate: 48000,
        durationSec: 1.4,
        leadSilenceSec: 0.4,
        tailSilenceSec: 0.4,
        freq: 330,
        amp: 0.55
      });
      const mix2 = makeWavBuffer({
        sampleRate: 48000,
        durationSec: 0.8,
        freq: 220,
        amp: 0.5
      });

      const [res1, res2] = await Promise.all([
        request(app)
          .post('/api/v1/workbench/separate')
          .set('Authorization', `Bearer ${tokenA}`)
          .attach('audio', mixWithSilence, 'song_one.wav'),
        request(app)
          .post('/api/v1/workbench/separate')
          .set('Authorization', `Bearer ${tokenA}`)
          .attach('audio', mix2, 'song_two.wav')
      ]);

      assert.equal(res1.status, 202);
      assert.equal(res2.status, 202);
      assert.equal(res1.body.status, 'QUEUED');
      assert.equal(res2.body.status, 'QUEUED');
      assert.ok(res1.body.jobId);
      assert.ok(res2.body.jobId);
      assert.notEqual(res1.body.jobId, res2.body.jobId);

      job1Id = res1.body.jobId;
      job2Id = res2.body.jobId;
      createdJobIds.push(job1Id, job2Id);

      const [job1, job2] = await Promise.all([
        pollJobUntilDone(tokenA, job1Id),
        pollJobUntilDone(tokenA, job2Id)
      ]);

      assert.equal(job1.status, 'COMPLETED', `Job 1 failed: ${job1.error}`);
      assert.equal(job2.status, 'COMPLETED', `Job 2 failed: ${job2.error}`);
      assert.equal(job1.stems.length, 4);
      assert.deepEqual(
        job1.stems.map((s) => s.name),
        ['vocals', 'drums', 'bass', 'other']
      );
      for (const stem of job1.stems) {
        assert.ok(stem.storageKey.startsWith('workbench/'));
        assert.match(stem.audioUrl, /X-Amz-Signature=/);
        assert.equal(stem.originalAudioUrl, stem.audioUrl);
        assert.equal(stem.originalDurationSec, stem.durationSec);
        assert.equal(stem.isTrimmed, false);
        assert.ok(stem.durationSec > 1.0);
      }
    });

    it('enforces Anti-IDOR (403) when User B accesses User A job endpoints', async () => {
      const resGet = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resGet.status, 403);

      const resZip = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/download-zip`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resZip.status, 403);

      const resSplitIdor = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          jobId: job1Id,
          stemName: 'vocals',
          regions: [{ name: 'stolen_clip', startSec: 0.1, endSec: 0.5 }]
        });
      assert.equal(resSplitIdor.status, 403);

      const resSend = await request(app)
        .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ title: 'Stolen Session' });
      assert.equal(resSend.status, 403);
    });

    it('splits a separated Tab 1 stem into named assets without altering job.stems and exports single asset cleanly', async () => {
      const beforeRes = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(beforeRes.status, 200);
      const beforeStems = beforeRes.body.stems;

      const resSplit = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          jobId: job1Id,
          stemName: 'vocals',
          fadeMs: 15,
          regions: [
            { name: 'vox_hook', startSec: 0.2, endSec: 0.6 },
            { name: 'vox_tail', startSec: 0.7, endSec: 1.1 }
          ]
        });

      assert.equal(resSplit.status, 200);
      assert.ok(resSplit.body.splitId);
      createdSplitIds.push(resSplit.body.splitId);
      assert.equal(resSplit.body.totalAssets, 2);
      assert.deepEqual(resSplit.body.sourceFormat, beforeRes.body.sourceFormat);
      assert.deepEqual(
        resSplit.body.assets.map((a) => a.name),
        ['vox_hook', 'vox_tail']
      );
      assert.deepEqual(
        resSplit.body.assets.map((a) => a.fileName),
        ['vox_hook.flac', 'vox_tail.flac']
      );
      for (const asset of resSplit.body.assets) {
        assert.ok(asset.storageKey.startsWith('workbench/'));
        assert.match(asset.audioUrl, /X-Amz-Signature=/);
        assert.match(asset.previewAudioUrl, /X-Amz-Signature=/);
        assert.ok(Math.abs(asset.durationSec - 0.4) < 0.02);
      }

      const firstAsset = resSplit.body.assets[0];
      const resExportFlac = await request(app)
        .get(`/api/v1/workbench/export?storageKey=${encodeURIComponent(firstAsset.storageKey)}&format=flac24&fileName=${encodeURIComponent(firstAsset.fileName)}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resExportFlac.status, 200);
      assert.match(resExportFlac.headers['content-type'], /audio\/flac/);
      assert.match(resExportFlac.headers['content-disposition'], /filename="vox_hook\.flac"/);

      const resExportIdor = await request(app)
        .get(`/api/v1/workbench/export?storageKey=${encodeURIComponent(firstAsset.storageKey)}&format=flac24`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resExportIdor.status, 403);

      const afterRes = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(afterRes.status, 200);
      for (let i = 0; i < beforeStems.length; i++) {
        assert.equal(afterRes.body.stems[i].storageKey, beforeStems[i].storageKey);
        assert.equal(afterRes.body.stems[i].durationSec, beforeStems[i].durationSec);
        assert.equal(afterRes.body.stems[i].isTrimmed, false);
      }
    });

    it('rejects unavailable split sources and missing selected stems without charging tokens', async () => {
      const redisKey = `workbench:job:${job1Id}`;
      const originalJob = JSON.parse(await redis.get(redisKey));
      const validRegions = [{ name: 'guard_case', startSec: 0.1, endSec: 0.3 }];
      const balanceBefore = await prisma.wallet.findUnique({ where: { userId: userA.user.id } });

      try {
        await redis.set(redisKey, JSON.stringify({ ...originalJob, status: 'QUEUED' }), 'EX', 86400);
        const notReady = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ jobId: job1Id, stemName: 'vocals', regions: validRegions });
        assert.equal(notReady.status, 400);
        assert.match(notReady.body.error, /belum selesai/i);

        await redis.set(redisKey, JSON.stringify({ ...originalJob, stems: [] }), 'EX', 86400);
        const emptyStems = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ jobId: job1Id, stemName: 'vocals', regions: validRegions });
        assert.equal(emptyStems.status, 400);
        assert.match(emptyStems.body.error, /belum selesai/i);

        await redis.set(redisKey, JSON.stringify(originalJob), 'EX', 86400);
        const invalidStem = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ jobId: job1Id, stemName: 'guitar', regions: validRegions });
        assert.equal(invalidStem.status, 400);
        assert.match(invalidStem.body.error, /Nama stem tidak valid/);

        const omittedStemJob = {
          ...originalJob,
          stems: originalJob.stems.filter((stem) => stem.name !== 'vocals')
        };
        await redis.set(redisKey, JSON.stringify(omittedStemJob), 'EX', 86400);
        const missingStem = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ jobId: job1Id, stemName: 'vocals', regions: validRegions });
        assert.equal(missingStem.status, 404);
        assert.match(missingStem.body.error, /Stem tidak ditemukan/);

        const noSource = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ regions: validRegions });
        assert.equal(noSource.status, 400);
        assert.match(noSource.body.error, /Unggah berkas audio|sertakan jobId/i);
      } finally {
        await redis.set(redisKey, JSON.stringify(originalJob), 'EX', 86400);
      }

      const balanceAfter = await prisma.wallet.findUnique({ where: { userId: userA.user.id } });
      assert.equal(balanceAfter.balance, balanceBefore.balance);
    });

    it('rejects split and stem exports when their manifest or job output is unavailable', async () => {
      const jobRedisKey = `workbench:job:${job1Id}`;
      const originalJob = JSON.parse(await redis.get(jobRedisKey));
      const emptySplitId = '33333333-3333-4333-8333-333333333333';
      createdSplitIds.push(emptySplitId);
      await redis.set(
        `workbench:split:${emptySplitId}`,
        JSON.stringify({ splitId: emptySplitId, userId: userA.user.id, sourceFileName: 'empty.wav', assets: [] }),
        'EX',
        86400
      );

      try {
        const emptySplitDownload = await request(app)
          .get(`/api/v1/workbench/splits/${emptySplitId}/download-zip`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(emptySplitDownload.status, 400);
        assert.match(emptySplitDownload.body.error, /belum tersedia/);

        await redis.set(jobRedisKey, JSON.stringify({ ...originalJob, status: 'QUEUED' }), 'EX', 86400);
        const queuedJobDownload = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/download-zip`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(queuedJobDownload.status, 400);
        assert.match(queuedJobDownload.body.error, /belum tersedia/);

        const queuedStemDownload = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/stems/vocals/download`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(queuedStemDownload.status, 400);

        const jobWithMissingStemObject = {
          ...originalJob,
          stems: originalJob.stems.map((stem) => stem.name === 'vocals'
            ? { ...stem, storageKey: `workbench/${userA.user.id}/missing-vocals-object.wav` }
            : stem)
        };
        await redis.set(jobRedisKey, JSON.stringify(jobWithMissingStemObject), 'EX', 86400);
        const missingStemObjectDownload = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/stems/vocals/download?format=wav24`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(missingStemObjectDownload.status, 404);
        assert.match(missingStemObjectDownload.body.error, /Berkas audio tidak ditemukan di penyimpanan/);

        await redis.set(jobRedisKey, JSON.stringify({ ...originalJob, status: 'QUEUED' }), 'EX', 86400);
        const queuedHandoff = await request(app)
          .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ stemNames: ['vocals'] });
        assert.equal(queuedHandoff.status, 400);
        assert.match(queuedHandoff.body.error, /belum siap/i);

        const invalidStemDownload = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/stems/guitar/download`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(invalidStemDownload.status, 400);
        assert.match(invalidStemDownload.body.error, /Nama stem tidak valid/);

        const jobWithoutVocals = {
          ...originalJob,
          stems: originalJob.stems.filter((stem) => stem.name !== 'vocals')
        };
        await redis.set(jobRedisKey, JSON.stringify(jobWithoutVocals), 'EX', 86400);
        const absentStemDownload = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/stems/vocals/download`)
          .set('Authorization', `Bearer ${tokenA}`);
        assert.equal(absentStemDownload.status, 404);
        assert.match(absentStemDownload.body.error, /Stem tidak ditemukan/);

        const missingHandoffStem = await request(app)
          .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ stemNames: ['vocals'] });
        assert.equal(missingHandoffStem.status, 400);
        assert.match(missingHandoffStem.body.error, /Sebagian stem.*tidak tersedia/i);
      } finally {
        await redis.set(jobRedisKey, JSON.stringify(originalJob), 'EX', 86400);
      }
    });

    it('downloads a valid ZIP archive containing all 4 FLAC stems by default', async () => {
      const resZip = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/download-zip`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);

      assert.equal(resZip.status, 200);
      assert.match(resZip.headers['content-type'], /application\/zip/);
      const zipBuf = resZip.body;
      assert.ok(Buffer.isBuffer(zipBuf));
      assert.equal(zipBuf[0], 0x50); // 'P'
      assert.equal(zipBuf[1], 0x4b); // 'K'

      const zip = new AdmZip(zipBuf);
      const entries = zip.getEntries();
      assert.equal(entries.length, 4);
      for (const entry of entries) {
        assert.match(entry.entryName, /\.flac$/i);
        assert.ok(entry.getData().length > 44);
      }

      // Verify FLAC 24-bit and MP3 320 kbps ZIP export formats + invalid format rejection
      const resFlacZip = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/download-zip?format=flac24`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resFlacZip.status, 200);
      const flacEntries = new AdmZip(resFlacZip.body).getEntries();
      assert.equal(flacEntries.length, 4);
      for (const entry of flacEntries) {
        assert.match(entry.entryName, /\.flac$/i);
      }

      const resMp3Zip = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/download-zip?format=mp3_320`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resMp3Zip.status, 200);
      const mp3Entries = new AdmZip(resMp3Zip.body).getEntries();
      assert.equal(mp3Entries.length, 4);
      for (const entry of mp3Entries) {
        assert.match(entry.entryName, /\.mp3$/i);
      }

      const resBadFmt = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/download-zip?format=ogg_bad`)
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(resBadFmt.status, 400);

      // Verify single stem download & Anti-IDOR
      const resStemFlac = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/stems/vocals/download?format=flac24`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resStemFlac.status, 200);
      assert.match(resStemFlac.headers['content-type'], /audio\/flac/);
      assert.match(resStemFlac.headers['content-disposition'], /vocals\.flac/);

      const resStemIdor = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}/stems/vocals/download?format=flac24`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resStemIdor.status, 403);

      // Verify /export Anti-IDOR and standalone transcoding
      const job1StatusForExport = await request(app)
        .get(`/api/v1/workbench/jobs/${job1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      const sampleExportKey = job1StatusForExport.body.stems[0].storageKey;

      const resExportIdor = await request(app)
        .get(`/api/v1/workbench/export?storageKey=${encodeURIComponent(sampleExportKey)}&format=mp3_320`)
        .set('Authorization', `Bearer ${tokenB}`);
      assert.equal(resExportIdor.status, 403);

      const resExportFlac = await request(app)
        .get(`/api/v1/workbench/export?storageKey=${encodeURIComponent(sampleExportKey)}&format=flac24&fileName=vocals.wav`)
        .set('Authorization', `Bearer ${tokenA}`)
        .parse(binaryParser)
        .buffer(true);
      assert.equal(resExportFlac.status, 200);
      assert.match(resExportFlac.headers['content-type'], /audio\/flac/);
      assert.match(resExportFlac.headers['content-disposition'], /filename="vocals\.flac"/);

      // Verify 'auto' respects MP3 sourceFormat recorded in Redis
      const rawJob1 = await redis.get(`workbench:job:${job1Id}`);
      const parsedJob1 = JSON.parse(rawJob1);
      const originalSourceFormat = parsedJob1.sourceFormat;
      parsedJob1.sourceFormat = { container: 'mp3', targetFormat: 'mp3', bitrateKbps: 192 };
      await redis.set(`workbench:job:${job1Id}`, JSON.stringify(parsedJob1), 'EX', 86400);
      try {
        const resAutoMp3 = await request(app)
          .get(`/api/v1/workbench/jobs/${job1Id}/download-zip?format=auto`)
          .set('Authorization', `Bearer ${tokenA}`)
          .parse(binaryParser)
          .buffer(true);
        assert.equal(resAutoMp3.status, 200);
        const autoEntries = new AdmZip(resAutoMp3.body).getEntries();
        assert.equal(autoEntries.length, 4);
        for (const entry of autoEntries) {
          assert.match(entry.entryName, /\.mp3$/i);
        }
      } finally {
        parsedJob1.sourceFormat = originalSourceFormat;
        await redis.set(`workbench:job:${job1Id}`, JSON.stringify(parsedJob1), 'EX', 86400);
      }
    });

    it('validates stemNames and duration alignment, then creates READY Session + 4 Tracks on send-to-session', async () => {
      const resInvalidStem = await request(app)
        .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ stemNames: ['invalid'] });
      assert.equal(resInvalidStem.status, 400);

      const resEmptyStems = await request(app)
        .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ stemNames: [] });
      assert.equal(resEmptyStems.status, 400);

      const resDuplicateStems = await request(app)
        .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ title: 'Single Vocal Stem', stemNames: ['vocals', 'vocals'] });
      assert.equal(resDuplicateStems.status, 201);
      const singleStemSession = await prisma.session.findUnique({
        where: { id: resDuplicateStems.body.session.id },
        include: { tracks: true }
      });
      assert.ok(singleStemSession);
      assert.equal(singleStemSession.title, 'Single Vocal Stem');
      assert.equal(singleStemSession.tracks.length, 1);
      assert.equal(singleStemSession.tracks[0].fileName, 'vocals.flac');
      assert.ok(singleStemSession.tracks[0].rawPreviewKey);

      // Verify duration mismatch guard on job2 by skewing one stem duration in Redis
      const rawJob2 = await redis.get(`workbench:job:${job2Id}`);
      const parsedJob2 = JSON.parse(rawJob2);
      parsedJob2.stems[0].durationSec = parsedJob2.stems[0].durationSec + 0.5;
      await redis.set(`workbench:job:${job2Id}`, JSON.stringify(parsedJob2), 'EX', 86400);

      const resMismatch = await request(app)
        .post(`/api/v1/workbench/jobs/${job2Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ title: 'Mismatched Stems' });
      assert.equal(resMismatch.status, 400);
      assert.match(resMismatch.body.error, /durasi|sinkron/i);

      // Happy path on job1
      const resSend = await request(app)
        .post(`/api/v1/workbench/jobs/${job1Id}/send-to-session`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ title: 'Workbench Session Handoff' });

      assert.equal(resSend.status, 201);
      assert.ok(resSend.body.session);
      assert.ok(resSend.body.message);

      const dbSession = await prisma.session.findUnique({
        where: { id: resSend.body.session.id },
        include: { tracks: true }
      });

      assert.ok(dbSession);
      assert.equal(dbSession.userId, userA.user.id);
      assert.equal(dbSession.title, 'Workbench Session Handoff');
      assert.equal(dbSession.status, 'READY');
      assert.equal(dbSession.sampleRate, 48000);
      assert.equal(dbSession.bitDepth, 24);
      assert.equal(dbSession.estimatedTokens, 5);
      assert.equal(dbSession.tracks.length, 4);

      const labels = dbSession.tracks.map((t) => t.instrumentLabel).sort();
      assert.deepEqual(labels, ['Bass', 'Drums: Overhead', 'Other', 'Vocals: Lead']);

      for (const track of dbSession.tracks) {
        assert.ok(track.originalStorageKey.startsWith(`sessions/${dbSession.id}/raw/`));
        assert.ok(track.rawPreviewKey?.startsWith(`sessions/${dbSession.id}/preview/`));
        const head = await s3Client.send(new HeadObjectCommand({
          Bucket: BUCKET_NAME,
          Key: track.originalStorageKey
        }));
        assert.ok(head.ContentLength > 44);
      }
    });

    it('supports direct-to-R2 workbench upload-init, sourceStorageKey guards, and staging cleanup', async () => {
      // 1. Validation on upload-init
      const badExt = await request(app)
        .post('/api/v1/workbench/upload-init')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ fileName: 'bad.txt', fileSize: 1024 });
      assert.equal(badExt.status, 400);

      const badSize = await request(app)
        .post('/api/v1/workbench/upload-init')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ fileName: 'huge.wav', fileSize: 101 * 1024 * 1024 });
      assert.equal(badSize.status, 400);

      // 2. Valid upload-init + direct PUT to presigned URL
      const initSplitRes = await request(app)
        .post('/api/v1/workbench/upload-init')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ fileName: 'direct_sfx.wav', mimeType: 'audio/wav', fileSize: 192044 });
      assert.equal(initSplitRes.status, 200);
      assert.ok(initSplitRes.body.storageKey.startsWith(`workbench/${userA.user.id}/staging/`));
      assert.match(initSplitRes.body.uploadUrl, /X-Amz-Signature=/);

      const directWav = makeMultiBurstWavBuffer({
        sampleRate: 48000,
        durationSec: 1.5,
        bursts: [{ startSec: 0.2, endSec: 0.8, freq: 520 }]
      });
      const putRes = await fetch(initSplitRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: directWav
      });
      assert.equal(putRes.ok, true);

      // 3. Cross-user & traversal guards on sourceStorageKey without charging tokens
      const balanceBeforeGuards = (await prisma.wallet.findUnique({ where: { userId: userA.user.id } })).balance;
      const crossUserSplit = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          sourceStorageKey: initSplitRes.body.storageKey,
          fileName: 'direct_sfx.wav',
          regions: [{ name: 'clip', startSec: 0.2, endSec: 0.6 }]
        });
      assert.equal(crossUserSplit.status, 403);

      const traversalSeparate = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sourceStorageKey: `workbench/${userA.user.id}/../other/file.wav`,
          fileName: 'file.wav'
        });
      assert.equal(traversalSeparate.status, 403);

      const missingKeySeparate = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sourceStorageKey: `workbench/${userA.user.id}/staging/nonexistent.wav`,
          fileName: 'nonexistent.wav'
        });
      assert.equal(missingKeySeparate.status, 400);

      const balanceAfterGuards = (await prisma.wallet.findUnique({ where: { userId: userA.user.id } })).balance;
      assert.equal(balanceAfterGuards, balanceBeforeGuards);

      // 4. Reject corrupt staged audio before token debit
      const corruptInit = await request(app)
        .post('/api/v1/workbench/upload-init')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ fileName: 'corrupt.wav', mimeType: 'audio/wav', fileSize: 64 });
      assert.equal(corruptInit.status, 200);
      await fetch(corruptInit.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: Buffer.from('not-a-valid-audio-header')
      });
      const corruptSep = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ sourceStorageKey: corruptInit.body.storageKey, fileName: 'corrupt.wav' });
      assert.equal(corruptSep.status, 400);
      assert.equal((await prisma.wallet.findUnique({ where: { userId: userA.user.id } })).balance, balanceBeforeGuards);

      // 5. Execute split via sourceStorageKey -> 200 + previewAudioUrl + staging key deleted
      const directSplitRes = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sourceStorageKey: initSplitRes.body.storageKey,
          fileName: 'direct_sfx.wav',
          fadeMs: 10,
          regions: [{ name: 'direct_clip', startSec: 0.2, endSec: 0.8 }]
        });
      assert.equal(directSplitRes.status, 200);
      createdSplitIds.push(directSplitRes.body.splitId);
      assert.equal(directSplitRes.body.assets[0].fileName, 'direct_clip.flac');
      assert.match(directSplitRes.body.assets[0].previewAudioUrl, /X-Amz-Signature=/);

      await assert.rejects(
        s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: initSplitRes.body.storageKey }))
      );

      // 6. Execute separate via sourceStorageKey -> 202 + previewAudioUrl + staging key deleted
      const initSepRes = await request(app)
        .post('/api/v1/workbench/upload-init')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ fileName: 'direct_mix.wav', mimeType: 'audio/wav', fileSize: 192044 });
      assert.equal(initSepRes.status, 200);
      await fetch(initSepRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: makeWavBuffer({ durationSec: 1.5 })
      });

      const directSepRes = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ sourceStorageKey: initSepRes.body.storageKey, fileName: 'direct_mix.wav' });
      assert.equal(directSepRes.status, 202);
      createdJobIds.push(directSepRes.body.jobId);
      const completedDirectJob = await pollJobUntilDone(tokenA, directSepRes.body.jobId);
      assert.equal(completedDirectJob.status, 'COMPLETED');
      assert.equal(completedDirectJob.stems.length, 4);
      for (const stem of completedDirectJob.stems) {
        assert.match(stem.previewAudioUrl, /X-Amz-Signature=/);
      }

      await assert.rejects(
        s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: initSepRes.body.storageKey }))
      );
    });
  });

  describe('export with an empty transcoder result', () => {
    const id = randomUUID();
    let storageKey;

    before(async () => {
      const userId = userA.user.id;
      storageKey = `workbench/${userId}/${id}/vocals.flac`;
      const track = { name: 'vocals', storageKey, fileName: 'vocals.flac' };
      createdJobIds.push(id);
      createdSplitIds.push(id);

      await redis.set(`workbench:job:${id}`, JSON.stringify({
        jobId: id, userId, status: 'COMPLETED', fileName: 'Mix.flac', stems: [track]
      }), 'EX', 3600);
      await redis.set(`workbench:split:${id}`, JSON.stringify({
        splitId: id, userId, sourceFileName: 'Mix.flac', assets: [track]
      }), 'EX', 3600);
    });

    for (const [label, endpoint, workerResult] of [
      ['single file', '/export', {}],
      ['single stem', `/jobs/${id}/stems/vocals/download`, { items: [] }],
      ['stem ZIP', `/jobs/${id}/download-zip`, {}],
      ['asset ZIP', `/splits/${id}/download-zip`, { items: [] }]
    ]) {
      it(`returns 502 for ${label} export when the transcoder returns no audio`, async (t) => {
        const workerUrl = 'http://workbench-empty-export.test';
        const settings = { PYTHON_WORKER_MODE: 'daemon', PYTHON_WORKER_URL: workerUrl };
        for (const [name, value] of Object.entries(settings)) {
          const previous = process.env[name];
          process.env[name] = value;
          t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
          });
        }

        let outputPath;
        const worker = t.mock.method(globalThis, 'fetch', async (url, options) => {
          assert.equal(url, `${workerUrl}/run`);
          const { mode, payload } = JSON.parse(options.body);
          assert.equal(mode, '--export-stdin');
          assert.equal(payload.items.length, 1);
          assert.equal(payload.items[0].sourceStorageKey, storageKey);
          outputPath = payload.items[0].outputPath;
          await fs.writeFile(outputPath, 'partial export');
          return Response.json(workerResult);
        });

        const res = await request(app)
          .get(`/api/v1/workbench${endpoint}`)
          .set('Authorization', `Bearer ${tokenA}`)
          .query(endpoint === '/export' ? { format: 'wav24', storageKey } : { format: 'wav24' });

        assert.equal(worker.mock.callCount(), 1);
        assert.equal(res.status, 502);
        assert.match(res.headers['content-type'], /^application\/json\b/);
        assert.equal(res.headers['content-disposition'], undefined);
        assert.deepEqual(res.body, { error: 'Worker tidak mengembalikan hasil ekspor audio' });
        assert.ok(outputPath);
        await assert.rejects(fs.access(path.dirname(outputPath)), { code: 'ENOENT' });
      });
    }
  });

  it('keeps owner polling available when a running Workbench job loses its Redis record', { timeout: 30000 }, async (t) => {
    const fileName = 'redis-recovery.wav';
    const audio = makeWavBuffer();
    const authorized = (req, token = tokenA) => req.set('Authorization', `Bearer ${token}`);
    const init = await authorized(request(app).post('/api/v1/workbench/upload-init'))
      .send({ fileName, mimeType: 'audio/wav', fileSize: audio.length })
      .expect(200);
    const upload = await fetch(init.body.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/wav' },
      body: audio
    });
    assert.equal(upload.ok, true);

    let announceWorker;
    const workerStarted = new Promise((resolve) => { announceWorker = resolve; });
    let releaseWorker;
    const workerMayFinish = new Promise((resolve) => { releaseWorker = resolve; });
    const workerUrl = 'http://workbench-recovery.test';
    const originalEnv = Object.fromEntries(['PYTHON_WORKER_MODE', 'PYTHON_WORKER_URL']
      .map((key) => [key, process.env[key]]));
    process.env.PYTHON_WORKER_MODE = 'daemon';
    process.env.PYTHON_WORKER_URL = workerUrl;
    t.after(async () => {
      releaseWorker();
      await enqueueSeparationTask(async () => {});
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, `${workerUrl}/run`);
      const { mode, payload } = JSON.parse(options.body);
      assert.equal(mode, '--separate-stdin');
      announceWorker(payload);
      await workerMayFinish;
      return Response.json(await spawnPythonWorker(payload, mode));
    });

    const queued = await authorized(request(app).post('/api/v1/workbench/separate'))
      .send({ sourceStorageKey: init.body.storageKey, fileName })
      .expect(202);
    const { jobId, tokensCharged } = queued.body;
    createdJobIds.push(jobId);
    const poll = (token = tokenA) => authorized(request(app).get(`/api/v1/workbench/jobs/${jobId}`), token);
    const { redisKey } = await workerStarted;
    assert.equal(redisKey, `workbench:job:${jobId}`);
    const { body: processing } = await poll().expect(200);
    assert.equal(processing.status, 'PROCESSING');

    assert.equal(await redis.del(redisKey), 1);
    // A Python progress update can recreate the record before the job finishes.
    const progressUpdate = { status: 'PROCESSING', progress: 65, stepMessage: 'Memisahkan audio' };
    await redis.set(redisKey, JSON.stringify(progressUpdate), 'EX', 86400);
    const { body: partial } = await poll().expect(200);
    assert.equal(partial.jobId, jobId);
    assert.equal(partial.fileName, fileName);
    assert.equal(partial.progress, 65);
    assert.equal(partial.stepMessage, progressUpdate.stepMessage);
    assert.deepEqual(partial.sourceFormat, processing.sourceFormat);
    await poll(tokenB).expect(403);

    await redis.del(redisKey);
    assert.equal((await poll().expect(200)).body.status, 'PROCESSING');
    await poll(tokenB).expect(403);
    // Leave a progress-only record for the worker and terminal update to merge.
    await redis.set(redisKey, JSON.stringify(progressUpdate), 'EX', 86400);
    releaseWorker();
    await enqueueSeparationTask(async () => {});

    const { body: completed } = await poll().expect(200);
    assert.equal(completed.status, 'COMPLETED', completed.error);
    assert.equal(completed.progress, 100);
    assert.equal(completed.fileName, fileName);
    assert.deepEqual(completed.sourceFormat, processing.sourceFormat);
    assert.equal(completed.stems.length, 4);
    assert.equal(JSON.parse(await redis.get(redisKey)).userId, userA.user.id);
    await poll(tokenB).expect(403);
    assert.deepEqual(
      await prisma.tokenTransaction.findMany({
        where: { referenceId: jobId },
        select: { type: true, amount: true }
      }),
      [{ type: 'DEDUCTION', amount: -tokensCharged }]
    );
    await redis.del(redisKey);
    await poll().expect(404);
  });

  describe('6. Workbench Token Deduction, 402 Guards & Auto-Refund', () => {
    it('deducts 5 tokens for AI Stem Separation and 3 tokens for Asset Splitter with atomic ledger entries', async () => {
      const billingUser = await createTestUser({
        name: 'Workbench Billing Tester',
        email: `wb-bill-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const billingToken = jwt.sign(
        { userId: billingUser.user.id, role: billingUser.user.role },
        secret,
        { expiresIn: '1d' }
      );

      // 1. Standalone split -> deducts 3 tokens (10 -> 7)
      const splitWav = makeWavBuffer({ durationSec: 1.0, freq: 330, amp: 0.5 });
      const resSplit = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${billingToken}`)
        .field('regions', JSON.stringify([{ name: 'clip_one', startSec: 0.1, endSec: 0.5 }]))
        .attach('audio', splitWav, 'split_bill.wav');

      assert.equal(resSplit.status, 200);
      assert.equal(resSplit.body.tokensCharged, 3);
      assert.equal(resSplit.body.walletBalance, 7);
      createdSplitIds.push(resSplit.body.splitId);

      const splitTx = await prisma.tokenTransaction.findFirst({
        where: { userId: billingUser.user.id, referenceId: resSplit.body.splitId, type: 'DEDUCTION' }
      });
      assert.ok(splitTx);
      assert.equal(splitTx.amount, -3);

      // 2. Stem separation -> deducts 5 tokens (7 -> 2)
      const sepWav = makeWavBuffer({ durationSec: 0.8, freq: 220, amp: 0.5 });
      const resSep = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${billingToken}`)
        .attach('audio', sepWav, 'sep_bill.wav');

      assert.equal(resSep.status, 202);
      assert.equal(resSep.body.tokensCharged, 5);
      assert.equal(resSep.body.walletBalance, 2);
      createdJobIds.push(resSep.body.jobId);

      const sepTx = await prisma.tokenTransaction.findFirst({
        where: { userId: billingUser.user.id, referenceId: resSep.body.jobId, type: 'DEDUCTION' }
      });
      assert.ok(sepTx);
      assert.equal(sepTx.amount, -5);

      const doneJob = await pollJobUntilDone(billingToken, resSep.body.jobId);
      assert.equal(doneJob.status, 'COMPLETED');

      // 3. Remaining balance is 2 -> both separate (needs 5) and split (needs 3) reject with 402
      const resSepLow = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${billingToken}`)
        .attach('audio', sepWav, 'sep_low.wav');
      assert.equal(resSepLow.status, 402);
      assert.match(resSepLow.body.error, /Saldo token tidak mencukupi/i);

      const resSplitLow = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${billingToken}`)
        .field('regions', JSON.stringify([{ name: 'clip_low', startSec: 0.1, endSec: 0.5 }]))
        .attach('audio', splitWav, 'split_low.wav');
      assert.equal(resSplitLow.status, 402);
      assert.match(resSplitLow.body.error, /Saldo token tidak mencukupi/i);

      const finalWallet = await prisma.wallet.findUnique({ where: { userId: billingUser.user.id } });
      assert.equal(finalWallet.balance, 2);
    });

    it('auto-refunds 3 tokens if Asset Splitter fails mid-processing and 5 tokens if Stem Separator job fails', async () => {
      const refundUser = await createTestUser({
        name: 'Workbench Refund Tester',
        email: `wb-refund-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const refundToken = jwt.sign(
        { userId: refundUser.user.id, role: refundUser.user.role },
        secret,
        { expiresIn: '1d' }
      );

      // 1. Trigger failing split using a COMPLETED Redis job whose stem S3 key points to nonexistent object
      const brokenJobId = '11111111-1111-4111-8111-111111111111';
      createdJobIds.push(brokenJobId);
      await redis.set(
        `workbench:job:${brokenJobId}`,
        JSON.stringify({
          jobId: brokenJobId,
          userId: refundUser.user.id,
          fileName: 'missing_stem.wav',
          sourceFormat: { container: 'wav', targetFormat: 'wav24', bitrateKbps: null },
          status: 'COMPLETED',
          progress: 100,
          stems: [
            {
              name: 'vocals',
              label: 'Vocals: Lead',
              storageKey: `workbench/${refundUser.user.id}/${brokenJobId}/nonexistent_vocals.wav`,
              durationSec: 2.0
            }
          ]
        }),
        'EX',
        3600
      );

      const resFailSplit = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${refundToken}`)
        .send({
          jobId: brokenJobId,
          stemName: 'vocals',
          regions: [{ name: 'bad_clip', startSec: 0.1, endSec: 0.5 }]
        });

      assert.ok(resFailSplit.status >= 400);

      const walletAfterSplitRefund = await prisma.wallet.findUnique({
        where: { userId: refundUser.user.id }
      });
      assert.equal(walletAfterSplitRefund.balance, 10);

      const splitRefundTx = await prisma.tokenTransaction.findFirst({
        where: { userId: refundUser.user.id, type: 'REFUND' },
        orderBy: { createdAt: 'desc' }
      });
      assert.ok(splitRefundTx);
      assert.equal(splitRefundTx.amount, 3);
      assert.match(splitRefundTx.description, /Auto-Refund/i);

      // 2. Trigger failing async separation: valid FLAC STREAMINFO header (42 bytes) + invalid frames
      // music-metadata parses duration from STREAMINFO, while Python soundfile decode fails -> triggers auto-refund
      const corruptFlac = Buffer.alloc(64);
      corruptFlac.write('fLaC', 0, 'ascii');
      corruptFlac[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
      corruptFlac[5] = 0x00;
      corruptFlac[6] = 0x00;
      corruptFlac[7] = 0x22; // 34 bytes
      corruptFlac.writeUInt16BE(4096, 8);
      corruptFlac.writeUInt16BE(4096, 10);
      // 20-bit sampleRate=48000 (0x0BB80), 3-bit (channels-1)=1, 5-bit (bps-1)=15, 36-bit totalSamples=48000
      // Pack 64 bits at offset 18:
      // 0x0BB80 << 44 | 1 << 41 | 15 << 36 | 48000 = 0x0BB803E00000BB80n
      const streamPacked = (BigInt(48000) << 44n) | (1n << 41n) | (15n << 36n) | BigInt(48000);
      corruptFlac.writeBigUInt64BE(streamPacked, 18);

      const resFailSep = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${refundToken}`)
        .attach('audio', corruptFlac, 'corrupt_audio.flac');

      assert.equal(resFailSep.status, 202);
      createdJobIds.push(resFailSep.body.jobId);
      const failedJob = await pollJobUntilDone(refundToken, resFailSep.body.jobId);
      assert.equal(failedJob.status, 'FAILED');
      assert.equal(failedJob.tokenRefunded, true);

      const walletAfterSepRefund = await prisma.wallet.findUnique({
        where: { userId: refundUser.user.id }
      });
      assert.equal(walletAfterSepRefund.balance, 10);

      const sepRefundTx = await prisma.tokenTransaction.findFirst({
        where: { userId: refundUser.user.id, referenceId: resFailSep.body.jobId, type: 'REFUND' }
      });
      assert.ok(sepRefundTx);
      assert.equal(sepRefundTx.amount, 5);
    });

    it('contains a refund failure and returns the original splitter worker error', async (t) => {
      const refundFailureUser = await createTestUser({
        name: 'Workbench Refund Failure Tester',
        email: `wb-refund-failure-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const refundFailureToken = jwt.sign(
        { userId: refundFailureUser.user.id, role: refundFailureUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      const brokenJobId = '22222222-2222-4222-8222-222222222222';
      createdJobIds.push(brokenJobId);
      await redis.set(
        `workbench:job:${brokenJobId}`,
        JSON.stringify({
          jobId: brokenJobId,
          userId: refundFailureUser.user.id,
          fileName: 'missing_source.wav',
          sourceFormat: { container: 'wav', targetFormat: 'wav24', bitrateKbps: null },
          status: 'COMPLETED',
          stems: [{
            name: 'vocals',
            storageKey: `workbench/${refundFailureUser.user.id}/${brokenJobId}/missing.wav`,
            durationSec: 1
          }]
        }),
        'EX',
        3600
      );

      const logEntries = [];
      t.mock.method(console, 'error', (...args) => logEntries.push(args));
      t.mock.method(WalletService, 'creditToken', async () => {
        throw new Error('Synthetic refund ledger failure');
      });

      const res = await request(app)
        .post('/api/v1/workbench/split')
        .set('Authorization', `Bearer ${refundFailureToken}`)
        .send({
          jobId: brokenJobId,
          stemName: 'vocals',
          regions: [{ name: 'missing_clip', startSec: 0.1, endSec: 0.5 }]
        });

      assert.equal(res.status, 500);
      assert.match(res.body.error, /Worker exited with code/);
      assert.ok(logEntries.some(([message]) => message === '[Workbench Auto-Refund Failed]'));

      const walletAfterFailure = await prisma.wallet.findUnique({
        where: { userId: refundFailureUser.user.id }
      });
      assert.equal(walletAfterFailure.balance, 7);
      const refundTransaction = await prisma.tokenTransaction.findFirst({
        where: { userId: refundFailureUser.user.id, type: 'REFUND' }
      });
      assert.equal(refundTransaction, null);
    });

    it('preserves non-404 S3 read errors during split ZIP download', async (t) => {
      const storageFailureSplitId = '33333333-3333-4333-8333-333333333333';
      createdSplitIds.push(storageFailureSplitId);
      await redis.set(
        `workbench:split:${storageFailureSplitId}`,
        JSON.stringify({
          userId: userA.user.id,
          splitId: storageFailureSplitId,
          sourceFileName: 'storage_failure.wav',
          sourceFormat: { container: 'wav', targetFormat: 'wav24', bitrateKbps: null },
          assets: [{
            name: 'vocals',
            storageKey: `workbench/${userA.user.id}/split-${storageFailureSplitId}/vocals.wav`,
            fileName: 'vocals.wav'
          }]
        }),
        'EX',
        3600
      );

      t.mock.method(s3Client, 'send', async () => {
        throw new Error('Synthetic S3 transport failure');
      });

      const res = await request(app)
        .get(`/api/v1/workbench/splits/${storageFailureSplitId}/download-zip?format=wav24`)
        .set('Authorization', `Bearer ${tokenA}`);

      assert.equal(res.status, 500);
      assert.match(res.body.error, /Synthetic S3 transport failure/);
    });

    it('contains a Python spawn failure, returns the spawn error, and refunds the splitter charge', async (t) => {
      const spawnFailureUser = await createTestUser({
        name: 'Workbench Spawn Failure Tester',
        email: `wb-spawn-failure-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const spawnFailureToken = jwt.sign(
        { userId: spawnFailureUser.user.id, role: spawnFailureUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      const previousPath = process.env.PATH;
      const spawnLogs = [];
      t.mock.method(console, 'error', (...args) => spawnLogs.push(args));

      try {
        process.env.PATH = `/tmp/polaris-no-python-${Date.now()}`;
        const res = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${spawnFailureToken}`)
          .field('regions', JSON.stringify([{ name: 'spawn_error', startSec: 0.1, endSec: 0.5 }]))
          .attach('audio', makeWavBuffer({ durationSec: 1 }), 'spawn_failure.wav');

        assert.equal(res.status, 500);
        assert.match(res.body.error, /spawn python3 ENOENT/i);
        assert.ok(spawnLogs.some(([message]) => message === '[Workbench Error]'));

        const walletAfterRefund = await prisma.wallet.findUnique({
          where: { userId: spawnFailureUser.user.id }
        });
        assert.equal(walletAfterRefund.balance, 10);
        const refund = await prisma.tokenTransaction.findFirst({
          where: { userId: spawnFailureUser.user.id, type: 'REFUND' }
        });
        assert.ok(refund);
        assert.equal(refund.amount, 3);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });

    it('maps recognized worker validation errors to HTTP 400 and refunds the splitter charge', async (t) => {
      const validationFailureUser = await createTestUser({
        name: 'Workbench Worker Validation Tester',
        email: `wb-worker-validation-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const validationFailureToken = jwt.sign(
        { userId: validationFailureUser.user.id, role: validationFailureUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      const previousPath = process.env.PATH;
      const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-validation-python-'));
      const fakePython = path.join(fakeBin, 'python3');
      const errorLogs = [];
      t.mock.method(console, 'error', (...args) => errorLogs.push(args));

      try {
        await fs.writeFile(
          fakePython,
          `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => { process.stderr.write('ValueError: hening audio input\\n'); process.exit(1); });\n`
        );
        await fs.chmod(fakePython, 0o755);
        process.env.PATH = fakeBin;

        const res = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${validationFailureToken}`)
          .field('regions', JSON.stringify([{ name: 'worker_validation', startSec: 0.1, endSec: 0.5 }]))
          .attach('audio', makeWavBuffer({ durationSec: 1 }), 'worker_validation.wav');

        assert.equal(res.status, 400);
        assert.match(res.body.error, /ValueError: hening audio input/);
        assert.equal(errorLogs.length, 0, 'client validation errors are not logged as server failures');

        const walletAfterRefund = await prisma.wallet.findUnique({
          where: { userId: validationFailureUser.user.id }
        });
        assert.equal(walletAfterRefund.balance, 10);
        const refund = await prisma.tokenTransaction.findFirst({
          where: { userId: validationFailureUser.user.id, type: 'REFUND' }
        });
        assert.ok(refund);
        assert.equal(refund.amount, 3);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(fakeBin, { recursive: true, force: true });
      }
    });

    it('rejects malformed successful worker output and refunds the splitter charge', async (t) => {
      const malformedOutputUser = await createTestUser({
        name: 'Workbench Malformed Output Tester',
        email: `wb-malformed-output-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const malformedOutputToken = jwt.sign(
        { userId: malformedOutputUser.user.id, role: malformedOutputUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      const previousPath = process.env.PATH;
      const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-fake-python-'));
      const fakePython = path.join(fakeBin, 'python3');
      const errorLogs = [];
      t.mock.method(console, 'error', (...args) => errorLogs.push(args));

      try {
        await fs.writeFile(
          fakePython,
          `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write('not-json'));\n`
        );
        await fs.chmod(fakePython, 0o755);
        process.env.PATH = fakeBin;

        const res = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${malformedOutputToken}`)
          .field('regions', JSON.stringify([{ name: 'bad_worker_output', startSec: 0.1, endSec: 0.5 }]))
          .attach('audio', makeWavBuffer({ durationSec: 1 }), 'malformed_output.wav');

        assert.equal(res.status, 500);
        assert.match(res.body.error, /Failed to parse worker output/);
        assert.ok(errorLogs.some(([message]) => message === '[Workbench Error]'));

        const walletAfterRefund = await prisma.wallet.findUnique({
          where: { userId: malformedOutputUser.user.id }
        });
        assert.equal(walletAfterRefund.balance, 10);
        const refund = await prisma.tokenTransaction.findFirst({
          where: { userId: malformedOutputUser.user.id, type: 'REFUND' }
        });
        assert.ok(refund);
        assert.equal(refund.amount, 3);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(fakeBin, { recursive: true, force: true });
      }
    });

    it('kills a worker at the timeout and refunds the splitter charge', async (t) => {
      const timeoutUser = await createTestUser({
        name: 'Workbench Timeout Tester',
        email: `wb-timeout-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const timeoutToken = jwt.sign(
        { userId: timeoutUser.user.id, role: timeoutUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      const previousPath = process.env.PATH;
      const originalSetTimeout = globalThis.setTimeout;
      const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-timeout-python-'));
      const fakePython = path.join(fakeBin, 'python3');
      const errorLogs = [];
      t.mock.method(console, 'error', (...args) => errorLogs.push(args));

      try {
        await fs.writeFile(fakePython, `#!${process.execPath}\nprocess.stdin.resume();\n`);
        await fs.chmod(fakePython, 0o755);
        process.env.PATH = fakeBin;
        globalThis.setTimeout = (callback, delay, ...args) =>
          originalSetTimeout(callback, delay === 180000 ? 10 : delay, ...args);

        const res = await request(app)
          .post('/api/v1/workbench/split')
          .set('Authorization', `Bearer ${timeoutToken}`)
          .field('regions', JSON.stringify([{ name: 'timeout_clip', startSec: 0.1, endSec: 0.5 }]))
          .attach('audio', makeWavBuffer({ durationSec: 1 }), 'timeout.wav');

        assert.equal(res.status, 500);
        assert.match(res.body.error, /Worker .* melebihi batas waktu/);
        assert.ok(errorLogs.some(([message]) => message === '[Workbench Error]'));
        const walletAfterRefund = await prisma.wallet.findUnique({
          where: { userId: timeoutUser.user.id }
        });
        assert.equal(walletAfterRefund.balance, 10);
        const refund = await prisma.tokenTransaction.findFirst({
          where: { userId: timeoutUser.user.id, type: 'REFUND' }
        });
        assert.ok(refund);
        assert.equal(refund.amount, 3);
      } finally {
        globalThis.setTimeout = originalSetTimeout;
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(fakeBin, { recursive: true, force: true });
      }
    });

    it('removes the queued job record when the separation debit fails', async (t) => {
      const debitFailureUser = await createTestUser({
        name: 'Workbench Debit Failure Tester',
        email: `wb-debit-failure-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        balance: 10
      });
      const secret = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl';
      const debitFailureToken = jwt.sign(
        { userId: debitFailureUser.user.id, role: debitFailureUser.user.role },
        secret,
        { expiresIn: '1d' }
      );
      t.mock.method(WalletService, 'debitWithBalanceCheck', async () => {
        throw new Error('Synthetic wallet debit failure');
      });

      const res = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${debitFailureToken}`)
        .attach('audio', makeWavBuffer({ durationSec: 1 }), 'debit_failure.wav');

      assert.equal(res.status, 500);
      assert.match(res.body.error, /Synthetic wallet debit failure/);
      const userJobKeys = await redis.keys(`workbench:job:*`);
      assert.equal(userJobKeys.some((key) => key.includes(debitFailureUser.user.id)), false);
      const walletAfterFailure = await prisma.wallet.findUnique({
        where: { userId: debitFailureUser.user.id }
      });
      assert.equal(walletAfterFailure.balance, 10);
    });
  });
});
