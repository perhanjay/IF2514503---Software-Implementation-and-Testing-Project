import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buffer as readStream } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand
} from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { enqueueSeparationTask, WorkbenchService } from '../src/services/workbenchService.js';

const userId = 'workbench-lifecycle-user';
const jobId = '838c6b68-6a1f-495a-a889-61864029a6e5';
const splitId = 'ae7a98de-4f76-4de2-ae21-16465e20e29a';
const workbenchPrefix = `workbench/${userId}`;

function makePcmWav(frameCount = 4800) {
  const sampleRate = 48000;
  const bytesPerSample = 3;
  const dataSize = frameCount * bytesPerSample;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * bytesPerSample, 28);
  wav.writeUInt16LE(bytesPerSample, 32);
  wav.writeUInt16LE(bytesPerSample * 8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  for (let frame = 0; frame < frameCount; frame++) {
    const sample = Math.round(4194303 * Math.sin(2 * Math.PI * 440 * frame / sampleRate));
    wav.writeIntLE(sample, 44 + frame * bytesPerSample, bytesPerSample);
  }
  return wav;
}

async function writeDiskUpload(t, bytes) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-workbench-lifecycle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'take.wav');
  await fs.writeFile(filePath, bytes);
  return { originalname: 'Take #1.wav', path: filePath };
}

function mockRedis(t, records = new Map()) {
  const previousStatus = redis.status;
  redis.status = 'ready';
  t.after(() => { redis.status = previousStatus; });
  t.mock.method(redis, 'get', async (key) => {
    const record = records.get(key);
    return record ? JSON.stringify(record) : null;
  });
  t.mock.method(redis, 'set', async (key, json, mode, ttl) => {
    assert.equal(mode, 'EX');
    assert.equal(ttl, 86400);
    records.set(key, JSON.parse(json));
    return 'OK';
  });
  return records;
}

function mockWorker(t, handler) {
  const env = {
    PYTHON_WORKER_MODE: 'daemon',
    PYTHON_WORKER_URL: 'http://workbench-lifecycle.test'
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = JSON.parse(options.body);
    requests.push({ url, ...request });
    return handler(request);
  });
  return requests;
}

function mockDiskStorage(t) {
  const uploads = [];
  t.mock.method(s3Client, 'send', async (command) => {
    assert.equal(command.input.Bucket, BUCKET_NAME);
    if (command instanceof HeadBucketCommand) return {};
    assert.ok(command instanceof PutObjectCommand);
    const { Body, ContentLength, ContentType, Key } = command.input;
    uploads.push({ Key, ContentLength, ContentType, bytes: await readStream(Body) });
    return {};
  });
  return uploads;
}

function mockBilling(t, cost) {
  const checkBalance = t.mock.method(WalletService, 'ensureSufficientBalance', async () => {});
  const debit = t.mock.method(WalletService, 'debitWithBalanceCheck', async () => ({
    wallet: { balance: 20 - cost }
  }));
  return { checkBalance, debit };
}

function hasStatus(statusCode, message) {
  return (error) => error.statusCode === statusCode && message.test(error.message);
}

describe('Workbench upload lifecycle', () => {
  it('streams a disk-backed 24-bit WAV to object storage and publishes a separated stem without a preview', async (t) => {
    const wav = makePcmWav();
    const file = await writeDiskUpload(t, wav);
    const records = mockRedis(t);
    const uploads = mockDiskStorage(t);
    const { checkBalance, debit } = mockBilling(t, 5);
    const requests = mockWorker(t, ({ payload }) => Response.json({
      durationSec: 0.1,
      stems: [{
        name: 'vocals', label: 'Vocals', durationSec: 0.1,
        storageKey: `${workbenchPrefix}/${payload.jobId}/vocals.flac`
      }]
    }));

    const queued = await WorkbenchService.startSeparation(userId, file);
    await enqueueSeparationTask(async () => {});
    assert.deepEqual(queued, {
      jobId: queued.jobId, status: 'QUEUED', fileName: file.originalname, tokensCharged: 5, walletBalance: 15
    });
    assert.deepEqual(checkBalance.mock.calls.map(({ arguments: args }) => args), [
      [userId, 5, 'pemisahan stem AI']
    ]);
    assert.deepEqual(debit.mock.calls.map(({ arguments: args }) => args), [
      [userId, 5, 'DEDUCTION', `AI Stem Separator: ${file.originalname}`, queued.jobId, 'pemisahan stem AI']
    ]);
    const sourceStorageKey = `${workbenchPrefix}/${queued.jobId}/source/Take__1.wav`;
    assert.deepEqual(uploads, [{ Key: sourceStorageKey, ContentLength: wav.length, ContentType: 'audio/wav', bytes: wav }]);
    await assert.rejects(fs.stat(file.path), { code: 'ENOENT' });
    const redisKey = `workbench:job:${queued.jobId}`;
    assert.deepEqual(requests, [{
      url: 'http://workbench-lifecycle.test/run', mode: '--separate-stdin',
      payload: { jobId: queued.jobId, userId, fileName: file.originalname, sourceStorageKey, redisKey }
    }]);
    const job = records.get(redisKey);
    assert.equal(job.durationSec, 0.1);
    assert.equal(job.stems[0].originalStorageKey, job.stems[0].storageKey);
    const status = await WorkbenchService.getJobStatus(queued.jobId, userId);
    assert.equal(status.status, 'COMPLETED');
    assert.equal(status.progress, 100);
    assert.deepEqual(status.sourceFormat, { container: 'wav', targetFormat: 'wav24', bitrateKbps: null });
    const [stem] = status.stems;
    assert.equal(stem.previewStorageKey, null);
    assert.equal(stem.previewAudioUrl, stem.audioUrl);
    assert.equal(stem.originalAudioUrl, stem.audioUrl);
    assert.equal(stem.durationSec, 0.1);
  });

  it('checks staged WAV contents and rejects empty audio or unreadable metadata before billing', async (t) => {
    const sourceStorageKey = `${workbenchPrefix}/staging/take.wav`;
    const emptyWav = makePcmWav(0);
    let body = () => ({ Body: emptyWav });
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: sourceStorageKey });
      if (command instanceof HeadObjectCommand) return { ContentLength: emptyWav.length };
      assert.ok(command instanceof GetObjectCommand);
      return body();
    });
    const { checkBalance, debit } = mockBilling(t, 5);

    const start = () => WorkbenchService.startSeparation(userId, null, { sourceStorageKey });
    const invalidAudio = hasStatus(400, /Berkas audio rusak atau format tidak didukung/);
    await assert.rejects(start(), invalidAudio);
    body = () => { throw new Error('Object store read interrupted during metadata inspection'); };
    await assert.rejects(start(), invalidAudio);
    assert.equal(storage.mock.callCount(), 4);
    assert.equal(checkBalance.mock.callCount(), 0);
    assert.equal(debit.mock.callCount(), 0);
  });
});

describe('Workbench split lifecycle', () => {
  it('streams disk uploads and supports omitted region names and optional worker asset fields', async (t) => {
    const wav = makePcmWav();
    const file = await writeDiskUpload(t, wav);
    const records = mockRedis(t);
    const uploads = mockDiskStorage(t);
    const { debit } = mockBilling(t, 3);
    const requests = mockWorker(t, ({ payload }) => Response.json({
      assets: [{ name: 'region_01', storageKey: `${workbenchPrefix}/split-${payload.splitId}/region_01.flac`, durationSec: 0.05 }]
    }));

    const result = await WorkbenchService.splitAudio({
      userId, file, regions: [{ startSec: '0.02', endSec: '0.07' }]
    });

    const sourceStorageKey = `${workbenchPrefix}/split-${result.splitId}/source_Take__1.wav`;
    assert.deepEqual(uploads, [{ Key: sourceStorageKey, ContentLength: wav.length, ContentType: 'audio/wav', bytes: wav }]);
    await assert.rejects(fs.stat(file.path), { code: 'ENOENT' });
    assert.deepEqual(requests, [{
      url: 'http://workbench-lifecycle.test/run', mode: '--split-stdin',
      payload: {
        userId, splitId: result.splitId, sourceStorageKey, fileName: file.originalname,
        regions: [{ name: '', startSec: 0.02, endSec: 0.07 }], fadeMs: 15
      }
    }]);
    assert.deepEqual(debit.mock.calls.map(({ arguments: args }) => args), [
      [userId, 3, 'DEDUCTION', `Asset Splitter (1 region): ${file.originalname}`, result.splitId, 'pemecahan aset audio']
    ]);
    const [asset] = result.assets;
    const { audioUrl, previewAudioUrl, ...manifestAsset } = asset;
    assert.equal(result.totalAssets, 1);
    assert.equal(asset.fileName, 'region_01.flac');
    assert.equal(asset.previewStorageKey, null);
    assert.ok(new URL(audioUrl).pathname.endsWith('/region_01.flac'));
    assert.equal(previewAudioUrl, audioUrl);
    assert.deepEqual(records.get(`workbench:split:${result.splitId}`).assets, [manifestAsset]);
  });

  it('does not issue a duplicate refund and preserves the split error if staged cleanup fails', async (t) => {
    const wav = makePcmWav();
    const sourceStorageKey = `${workbenchPrefix}/staging/take.wav`;
    const refundQueries = [];
    const findFirst = prisma.tokenTransaction.findFirst;
    prisma.tokenTransaction.findFirst = async (query) => {
      refundQueries.push(query);
      return { id: 'existing-refund', type: 'REFUND' };
    };
    t.after(() => { prisma.tokenTransaction.findFirst = findFirst; });
    const credit = t.mock.method(WalletService, 'creditToken', async () => {});
    const { debit } = mockBilling(t, 3);
    const requests = mockWorker(t, () => Response.json({ error: 'Region exceeds audio duration' }, { status: 400 }));
    const deletes = [];
    t.mock.method(s3Client, 'send', async (command) => {
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: sourceStorageKey });
      if (command instanceof HeadObjectCommand) return { ContentLength: wav.length };
      if (command instanceof GetObjectCommand) return { Body: wav };
      assert.ok(command instanceof DeleteObjectCommand);
      deletes.push(command.input.Key);
      throw new Error('Cleanup temporarily unavailable');
    });

    await assert.rejects(WorkbenchService.splitAudio({
      userId, sourceStorageKey, regions: [{ name: 'Long region', startSec: 0, endSec: 1 }]
    }), hasStatus(400, /Region exceeds audio duration/));
    const [{ payload }] = requests;
    assert.equal(payload.fileName, 'take.wav');
    assert.equal(debit.mock.calls[0].arguments[4], payload.splitId);
    assert.deepEqual(refundQueries, [{ where: { userId, referenceId: payload.splitId, type: 'REFUND' } }]);
    assert.equal(credit.mock.callCount(), 0);
    assert.deepEqual(deletes, [sourceStorageKey]);
  });
});

describe('Workbench export compatibility', () => {
  it('infers a FLAC filename when splitting a legacy separated stem without format or filename metadata', async (t) => {
    const storageKey = `${workbenchPrefix}/${jobId}/bass`;
    const records = mockRedis(t, new Map([[`workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED', stems: [{ name: 'bass', storageKey, durationSec: 0.1 }]
    }]]));
    mockBilling(t, 3);
    const requests = mockWorker(t, ({ payload }) => Response.json({
      assets: [{
        name: 'Bass fill', fileName: 'Bass fill.flac', durationSec: 0.05,
        storageKey: `${workbenchPrefix}/split-${payload.splitId}/bass_fill.flac`
      }]
    }));

    const result = await WorkbenchService.splitAudio({
      userId, jobId, stemName: 'bass', regions: [{ name: 'Bass fill', startSec: 0, endSec: 0.05 }]
    });
    assert.equal(result.sourceFormat, null);
    assert.equal(result.sourceFileName, 'bass.flac');
    assert.equal(requests[0].payload.fileName, 'bass.flac');
    assert.equal(requests[0].payload.sourceStorageKey, storageKey);
    assert.deepEqual(records.get(`workbench:job:${jobId}`).stems, [{ name: 'bass', storageKey, durationSec: 0.1 }]);
  });

  it('returns empty stems in status and rejects export of a queued legacy job without a stems field', async (t) => {
    mockRedis(t, new Map([[`workbench:job:${jobId}`, { jobId, userId, status: 'QUEUED' }]]));

    const status = await WorkbenchService.getJobStatus(jobId, userId);
    assert.equal(status.status, 'QUEUED');
    assert.deepEqual(status.stems, []);
    await assert.rejects(
      WorkbenchService.downloadJobStem(jobId, userId, 'bass'),
      hasStatus(400, /Stem hasil pemisahan belum tersedia/)
    );
  });

  it('downloads transcoded stems using stored filenames or extensionless legacy storage keys', async (t) => {
    const wav = makePcmWav();
    const bassKey = `${workbenchPrefix}/${jobId}/bass`;
    const drumsKey = `${workbenchPrefix}/${jobId}/drums.flac`;
    mockRedis(t, new Map([[`workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED', fileName: 'Mix.wav',
      stems: [{ name: 'bass', storageKey: bassKey }, { name: 'drums', storageKey: drumsKey, fileName: 'Drums take.flac' }]
    }]]));
    const requests = mockWorker(t, async ({ payload }) => {
      const items = await Promise.all(payload.items.map(async (item) => {
        await fs.writeFile(item.outputPath, wav);
        return { outputPath: item.outputPath };
      }));
      return Response.json({ items });
    });

    for (const name of ['drums', 'bass']) {
      const result = await WorkbenchService.downloadJobStem(jobId, userId, name, 'wav24');
      assert.deepEqual(result, { filename: `${name}.wav`, mimeType: 'audio/wav', buffer: wav });
    }
    const zip = await WorkbenchService.downloadJobZip(jobId, userId, 'wav24');
    assert.equal(zip.filename, 'Polaris_Workbench_Mix_Stems.zip');
    assert.deepEqual(new AdmZip(zip.buffer).getEntries().map((entry) => entry.entryName), ['bass.wav', 'drums.wav']);
    assert.deepEqual(requests.map(({ mode }) => mode), Array(3).fill('--export-stdin'));
    assert.deepEqual(requests.map(({ payload }) => payload.items.map(({ fileName, sourceStorageKey }) => [
      fileName, sourceStorageKey
    ])), [
      [['Drums take.flac', drumsKey]],
      [['bass.flac', bassKey]],
      [['bass.flac', bassKey], ['Drums take.flac', drumsKey]]
    ]);
    for (const { payload } of requests.slice(0, 2)) {
      await assert.rejects(fs.stat(path.dirname(payload.items[0].outputPath)), { code: 'ENOENT' });
    }
  });

  it('exports both a named asset and an extensionless asset from a persisted split manifest', async (t) => {
    const wav = makePcmWav();
    const introKey = `${workbenchPrefix}/split-${splitId}/intro`;
    const outroKey = `${workbenchPrefix}/split-${splitId}/outro.flac`;
    mockRedis(t, new Map([[`workbench:split:${splitId}`, {
      splitId, userId, sourceFileName: 'Mix.wav',
      assets: [{ name: 'intro', storageKey: introKey }, { name: 'outro', storageKey: outroKey, fileName: 'Outro take.flac' }]
    }]]));
    const requests = mockWorker(t, async ({ payload }) => {
      for (const item of payload.items) await fs.writeFile(item.outputPath, wav);
      return Response.json({ items: payload.items.map(({ outputPath }) => ({ outputPath })) });
    });

    const { filename, buffer } = await WorkbenchService.downloadSplitZip(splitId, userId, 'wav24');
    assert.equal(filename, 'Polaris_Workbench_Mix_Assets.zip');
    assert.deepEqual(requests[0].payload.items.map(({ sourceStorageKey, fileName }) => [sourceStorageKey, fileName]), [
      [introKey, 'intro.flac'], [outroKey, 'Outro take.flac']
    ]);
    const entries = new AdmZip(buffer).getEntries();
    assert.deepEqual(entries.map((entry) => entry.entryName), ['intro.wav', 'outro.wav']);
    for (const entry of entries) {
      assert.deepEqual(entry.getData(), wav);
    }
  });

  it('uses a 320 kbps fallback for MP3 exports when the source bitrate is missing', async (t) => {
    const fixture = await fs.readFile(new URL('./fixtures/workbench-tone.mp3', import.meta.url));
    const storageKey = `${workbenchPrefix}/vocals.flac`;
    const requests = mockWorker(t, async ({ payload }) => {
      const [item] = payload.items;
      await fs.writeFile(item.outputPath, fixture);
      return Response.json({ items: [{ outputPath: item.outputPath }] });
    });

    const result = await WorkbenchService.exportStorageObject(userId, {
      storageKey, fileName: 'Vocal take.mp3', sourceTargetFormat: 'mp3'
    });

    assert.deepEqual(result, { filename: 'Vocal_take.mp3', mimeType: 'audio/mpeg', buffer: fixture });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].mode, '--export-stdin');
    const [item] = requests[0].payload.items;
    assert.equal(item.sourceStorageKey, storageKey);
    assert.equal(item.fileName, 'vocals.flac');
    assert.equal(item.targetFormat, 'mp3');
    assert.equal(item.bitrateKbps, 320);
    await assert.rejects(fs.stat(path.dirname(item.outputPath)), { code: 'ENOENT' });
  });
});
