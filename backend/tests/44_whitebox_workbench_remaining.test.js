import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand
} from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { enqueueSeparationTask, WorkbenchService } from '../src/services/workbenchService.js';

const userId = 'workbench-buffered-user';
const jobId = '79a0e301-01a4-4f05-a387-1452554bdd76';
const splitId = 'e8e704d3-113b-49f0-bf83-0f5f74bcabfd';
const jobKey = `workbench:job:${jobId}`;
const splitKey = `workbench:split:${splitId}`;
const storagePrefix = `workbench/${userId}`;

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
  const settings = {
    PYTHON_WORKER_MODE: 'daemon',
    PYTHON_WORKER_URL: 'http://workbench-buffered.test'
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://workbench-buffered.test/run');
    const request = JSON.parse(options.body);
    requests.push(request);
    return handler(request);
  });
  return requests;
}

function httpError(statusCode, pattern) {
  return (error) => error.statusCode === statusCode && pattern.test(error.message);
}

describe('Workbench buffered uploads', () => {
  it('rejects missing names and empty buffered files before checking the wallet', async (t) => {
    const balance = t.mock.method(WalletService, 'ensureSufficientBalance', async () => {});
    const storage = t.mock.method(s3Client, 'send', async () => {});
    for (const file of [
      { originalname: 'empty.wav' },
      { originalname: 'empty.wav', buffer: Buffer.alloc(0) }
    ]) {
      await assert.rejects(WorkbenchService.startSeparation(userId, file), httpError(400, /0 byte/));
    }
    await assert.rejects(
      WorkbenchService.startSeparation(userId, { buffer: Buffer.from('missing filename') }),
      httpError(400, /Format berkas tidak didukung/)
    );
    assert.equal(balance.mock.callCount(), 0);
    assert.equal(storage.mock.callCount(), 0);
  });

  it('signs staged WAVs using the default content type when the client omits it', async (t) => {
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof HeadBucketCommand);
      assert.equal(command.input.Bucket, BUCKET_NAME);
      return {};
    });

    const upload = await WorkbenchService.initUpload(userId, { fileName: 'Mix.WAV', size: 9600 });
    const url = new URL(upload.uploadUrl);
    assert.equal(upload.contentType, 'audio/wav');
    assert.ok(url.pathname.endsWith(`/${upload.storageKey}`));
    assert.equal(url.searchParams.get('X-Amz-Expires'), '3600');
    assert.equal(storage.mock.callCount(), 1);
  });

  it('uploads the exact buffered bytes for separation and splitting even when size is inaccurate', async (t) => {
    const audio = await fs.readFile(new URL('./fixtures/workbench-tone-128.mp3', import.meta.url));
    const file = { originalname: 'Mix #1.mp3', mimetype: 'audio/mpeg', buffer: audio, size: 1 };
    const records = mockRedis(t);
    t.mock.method(WalletService, 'ensureSufficientBalance', async () => {});
    const debit = t.mock.method(WalletService, 'debitWithBalanceCheck', async (_userId, cost) => ({
      wallet: { balance: 20 - cost }
    }));
    const uploads = [];
    t.mock.method(s3Client, 'send', async (command) => {
      assert.equal(command.input.Bucket, BUCKET_NAME);
      if (command instanceof HeadBucketCommand) return {};
      assert.ok(command instanceof PutObjectCommand);
      uploads.push(command.input);
      return {};
    });
    const requests = mockWorker(t, ({ mode, payload }) => {
      if (mode === '--separate-stdin') return Response.json({
        durationSec: 0.5,
        stems: [{ name: 'vocals', storageKey: `${storagePrefix}/${payload.jobId}/vocals.flac`, durationSec: 0.5 }]
      });
      assert.equal(mode, '--split-stdin');
      return Response.json({
        assets: [{ name: 'Intro', storageKey: `${storagePrefix}/split-${payload.splitId}/intro.flac`, durationSec: 0.1 }]
      });
    });

    const queued = await WorkbenchService.startSeparation(userId, file);
    await enqueueSeparationTask(async () => {});
    const split = await WorkbenchService.splitAudio({
      userId, file, regions: [{ name: 'Intro', startSec: 0, endSec: 0.1 }], fadeMs: 0
    });

    assert.deepEqual(uploads.map(({ Key, Body, ContentLength, ContentType }) => ({
      Key, Body, ContentLength, ContentType
    })), [
      {
        Key: `${storagePrefix}/${queued.jobId}/source/Mix__1.mp3`,
        Body: audio, ContentLength: audio.length, ContentType: 'audio/mpeg'
      },
      {
        Key: `${storagePrefix}/split-${split.splitId}/source_Mix__1.mp3`,
        Body: audio, ContentLength: audio.length, ContentType: 'audio/mpeg'
      }
    ]);
    assert.deepEqual(requests.map(({ payload }) => payload.sourceStorageKey), uploads.map(({ Key }) => Key));
    assert.equal(requests[1].payload.fadeMs, 0);
    assert.deepEqual(debit.mock.calls.map(({ arguments: args }) => [args[0], args[1], args[4]]), [
      [userId, 5, queued.jobId], [userId, 3, split.splitId]
    ]);
    const status = await WorkbenchService.getJobStatus(queued.jobId, userId);
    const sourceFormat = { container: 'mp3', targetFormat: 'mp3', bitrateKbps: 192 };
    assert.deepEqual(status.sourceFormat, sourceFormat);
    assert.deepEqual(split.sourceFormat, sourceFormat);
    assert.equal(status.status, 'COMPLETED');
    assert.equal(status.stems[0].name, 'vocals');
    assert.equal(split.assets[0].name, 'Intro');
    assert.equal(records.get(`workbench:split:${split.splitId}`).assets[0].name, 'Intro');
  });
});

describe('Workbench export and handoff compatibility', () => {
  it('uses a default download name when the optional filename contains directory separators only', async (t) => {
    const storageKey = `${storagePrefix}/take.flac`;
    const bytes = Buffer.from('original FLAC');
    t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof GetObjectCommand);
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: storageKey });
      return { Body: { transformToByteArray: async () => bytes } };
    });

    const result = await WorkbenchService.exportStorageObject(userId, { storageKey, fileName: '/' });
    assert.deepEqual(result, { filename: 'audio.flac', mimeType: 'audio/flac', buffer: bytes });
  });

  it('uses an audio filename for transcoding an older asset without a display name', async (t) => {
    const storageKey = `${storagePrefix}/split-${splitId}/intro.flac`;
    mockRedis(t, new Map([[splitKey, {
      splitId, userId, sourceFileName: 'Mix.wav',
      assets: [{ name: '', storageKey, fileName: 'Original intro.flac' }]
    }]]));
    const audio = Buffer.from('transcoded intro');
    const requests = mockWorker(t, async ({ payload }) => {
      const [item] = payload.items;
      await fs.writeFile(item.outputPath, audio);
      return Response.json({ items: [{ name: 'intro', outputPath: item.outputPath }] });
    });

    const result = await WorkbenchService.downloadSplitZip(splitId, userId, 'wav24');
    const [item] = requests[0].payload.items;
    assert.equal(item.sourceStorageKey, storageKey);
    assert.equal(item.fileName, 'Original intro.flac');
    assert.equal(path.basename(item.outputPath), '0_audio.wav');
    const [entry] = new AdmZip(result.buffer).getEntries();
    assert.equal(entry.entryName, 'intro.wav');
    assert.deepEqual(entry.getData(), audio);
  });

  it('removes the export workspace when the transcoder returns no item for a single download', async (t) => {
    const storageKey = `${storagePrefix}/take.flac`;
    const requests = mockWorker(t, async ({ payload }) => {
      await fs.writeFile(payload.items[0].outputPath, 'unfinished export');
      return Response.json(null);
    });

    await assert.rejects(
      WorkbenchService.exportStorageObject(userId, { storageKey, format: 'wav24' }),
      { statusCode: 502, message: 'Worker tidak mengembalikan hasil ekspor audio' }
    );
    const [item] = requests[0].payload.items;
    assert.equal(item.targetFormat, 'wav24');
    assert.equal(item.sourceStorageKey, storageKey);
    await assert.rejects(fs.stat(path.dirname(item.outputPath)), { code: 'ENOENT' });
  });

  it('preserves worker errors and cleans up when a saved stem lacks its storage reference', async (t) => {
    mockRedis(t, new Map([[jobKey, {
      jobId, userId, status: 'COMPLETED', fileName: 'Mix.wav',
      stems: [{ name: 'vocals', durationSec: 0.5 }]
    }]]));
    const storage = t.mock.method(s3Client, 'send', async () => {});
    const requests = mockWorker(t, () => Response.json({ error: 'Source object is missing' }, { status: 400 }));
    const failure = httpError(400, /Source object is missing/);

    await assert.rejects(WorkbenchService.downloadJobZip(jobId, userId), failure);
    await assert.rejects(WorkbenchService.downloadJobStem(jobId, userId, 'vocals'), failure);

    assert.equal(storage.mock.callCount(), 0);
    assert.equal(requests.length, 2);
    for (const { mode, payload: { items: [item] } } of requests) {
      assert.equal(mode, '--export-stdin');
      assert.equal(item.fileName, 'vocals.flac');
      assert.equal(item.sourceStorageKey, undefined);
      await assert.rejects(fs.stat(path.dirname(item.outputPath)), { code: 'ENOENT' });
    }
  });

  it('uses the Other classification when handing off a previously stored stem with an unknown instrument', async (t) => {
    const storageKey = `${storagePrefix}/${jobId}/guitar.flac`;
    mockRedis(t, new Map([[jobKey, {
      jobId, userId, status: 'COMPLETED', fileName: 'Mix.wav',
      stems: [{ name: 'guitar', storageKey, durationSec: 0.5 }]
    }]]));
    const copy = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof CopyObjectCommand);
      return {};
    });
    const transaction = prisma.$transaction;
    prisma.$transaction = async (fn) => fn({
      session: {
        create: async ({ data, include }) => {
          assert.deepEqual(include, { tracks: true });
          return { ...data, tracks: data.tracks.create };
        }
      }
    });
    t.after(() => { prisma.$transaction = transaction; });

    const { session } = await WorkbenchService.sendJobToSession(jobId, userId);
    const [track] = session.tracks;
    assert.equal(session.title, 'Mix (Workbench)');
    assert.equal(session.status, 'READY');
    assert.equal(track.fileName, 'guitar.flac');
    assert.equal(track.instrumentLabel, 'Other');
    assert.equal(track.detectedLabel, 'Other');
    assert.equal(track.durationSec, 0.5);
    assert.deepEqual(copy.mock.calls.map(({ arguments: [command] }) => command.input), [{
      Bucket: BUCKET_NAME, CopySource: `${BUCKET_NAME}/${storageKey}`, Key: track.originalStorageKey
    }]);
  });
});
