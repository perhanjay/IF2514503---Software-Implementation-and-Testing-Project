import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { enqueueSeparationTask, WorkbenchService } from '../src/services/workbenchService.js';

const userId = 'workbench-edge-user';
const jobId = 'c24f596b-cb80-416b-84c3-649bc9a280ae';
const jobKey = `workbench:job:${jobId}`;
const stagedKey = `workbench/${userId}/staging/Take.mp3`;
const workerUrl = 'http://workbench-edge.test';

function mockRedis(t, records = new Map()) {
  const previousStatus = redis.status;
  redis.status = 'ready';
  t.after(() => { redis.status = previousStatus; });
  t.mock.method(redis, 'get', async (key) => {
    return records.has(key) ? JSON.stringify(records.get(key)) : null;
  });
  const write = t.mock.method(redis, 'set', async (key, json) => {
    records.set(key, JSON.parse(json));
    return 'OK';
  });
  return { records, write };
}

async function mockStagedAudio(t) {
  const audio = await fs.readFile(new URL('./fixtures/workbench-tone-128.mp3', import.meta.url));
  return t.mock.method(s3Client, 'send', async (command) => {
    assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: stagedKey });
    if (command instanceof HeadObjectCommand) return { ContentLength: audio.length };
    if (command instanceof GetObjectCommand) return { Body: audio };
    assert.ok(command instanceof DeleteObjectCommand);
    return {};
  });
}

function mockWorker(t, mode, handler) {
  const settings = { PYTHON_WORKER_MODE: 'daemon', PYTHON_WORKER_URL: workerUrl };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${workerUrl}/run`);
    const request = JSON.parse(options.body);
    assert.equal(request.mode, mode);
    return Response.json(await handler(request.payload));
  });
}

function mockBilling(t) {
  t.mock.method(WalletService, 'ensureSufficientBalance', async () => {});
  return t.mock.method(WalletService, 'debitWithBalanceCheck', async (_userId, cost) => ({
    wallet: { balance: 20 - cost }
  }));
}

function hasStatus(statusCode, message) {
  return (error) => error.statusCode === statusCode && message.test(error.message);
}

describe('Workbench worker responses and saved state', () => {
  it('preserves owner access and input metadata when a queued job loses its Redis record', async (t) => {
    const { records } = mockRedis(t);
    const debit = mockBilling(t);
    const storage = await mockStagedAudio(t);
    const sourceFormat = { container: 'mp3', targetFormat: 'mp3', bitrateKbps: 192 };
    let processingRecord;
    const worker = mockWorker(t, '--separate-stdin', (payload) => {
      processingRecord = records.get(payload.redisKey);
      return {
        durationSec: 0.5,
        stems: [{ name: 'vocals', storageKey: `workbench/${userId}/${payload.jobId}/vocals.flac`, durationSec: 0.5 }]
      };
    });

    let releaseQueue;
    const queueGate = new Promise((resolve) => { releaseQueue = resolve; });
    const blocker = enqueueSeparationTask(() => queueGate);

    let queued;
    try {
      queued = await WorkbenchService.startSeparation(userId, null, { sourceStorageKey: stagedKey });
      assert.equal(records.delete(`workbench:job:${queued.jobId}`), true);

      const status = await WorkbenchService.getJobStatus(queued.jobId, userId);
      assert.equal(status.status, 'QUEUED');
      assert.equal(status.progress, 0);
      assert.equal(status.fileName, 'Take.mp3');
      assert.deepEqual(status.sourceFormat, sourceFormat);
      await assert.rejects(
        WorkbenchService.getJobStatus(queued.jobId, 'another-user'),
        hasStatus(403, /bukan pemilik pekerjaan ini/)
      );
      assert.equal(worker.mock.callCount(), 0);
    } finally {
      releaseQueue();
      await blocker;
      await enqueueSeparationTask(async () => {});
    }

    assert.equal(processingRecord.status, 'PROCESSING');
    assert.equal(processingRecord.userId, userId);
    assert.equal(processingRecord.sourceStorageKey, stagedKey);
    assert.deepEqual(processingRecord.sourceFormat, sourceFormat);
    const completed = await WorkbenchService.getJobStatus(queued.jobId, userId);
    assert.equal(completed.status, 'COMPLETED');
    assert.deepEqual(completed.sourceFormat, sourceFormat);
    assert.deepEqual(completed.stems.map(({ name }) => name), ['vocals']);
    assert.equal(debit.mock.callCount(), 1);
    assert.equal(worker.mock.callCount(), 1);
    assert.ok(storage.mock.calls.at(-1).arguments[0] instanceof DeleteObjectCommand);
  });

  it('writes a terminal job update when the Redis record expires during separation', async (t) => {
    const { records, write } = mockRedis(t);
    const debit = mockBilling(t);
    const storage = await mockStagedAudio(t);
    const worker = mockWorker(t, '--separate-stdin', (payload) => {
      assert.equal(records.get(payload.redisKey).status, 'PROCESSING');
      records.delete(payload.redisKey);
      return {
        durationSec: 0.5,
        stems: [{ name: 'vocals', storageKey: `workbench/${userId}/${payload.jobId}/vocals.flac`, durationSec: 0.5 }]
      };
    });

    const queued = await WorkbenchService.startSeparation(userId, null, { sourceStorageKey: stagedKey });
    await enqueueSeparationTask(async () => {});

    const key = `workbench:job:${queued.jobId}`;
    const completed = records.get(key);
    assert.equal(completed.jobId, queued.jobId);
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.progress, 100);
    assert.equal(completed.stems[0].name, 'vocals');
    const status = await WorkbenchService.getJobStatus(queued.jobId, userId);
    assert.equal(status.status, 'COMPLETED');
    assert.equal(status.fileName, queued.fileName);
    assert.equal(status.stems[0].name, 'vocals');
    assert.deepEqual(write.mock.calls.at(-1).arguments.slice(2), ['EX', 86400]);
    assert.equal(debit.mock.callCount(), 1);
    assert.equal(worker.mock.callCount(), 1);
    assert.ok(storage.mock.calls.at(-1).arguments[0] instanceof DeleteObjectCommand);
  });

  it('publishes an empty stem list when the worker omits stems and blocks download', async (t) => {
    mockRedis(t);
    mockBilling(t);
    await mockStagedAudio(t);
    mockWorker(t, '--separate-stdin', () => ({ durationSec: 0.5 }));

    const queued = await WorkbenchService.startSeparation(userId, null, { sourceStorageKey: stagedKey });
    await enqueueSeparationTask(async () => {});

    const status = await WorkbenchService.getJobStatus(queued.jobId, userId);
    assert.equal(status.status, 'COMPLETED');
    assert.equal(status.progress, 100);
    assert.deepEqual(status.stems, []);
    await assert.rejects(
      WorkbenchService.downloadJobZip(queued.jobId, userId),
      hasStatus(400, /belum tersedia untuk diunduh/)
    );
  });

  it('stores an empty split manifest and removes the staged upload when the worker omits assets', async (t) => {
    const { records } = mockRedis(t);
    const debit = mockBilling(t);
    const storage = await mockStagedAudio(t);
    const regions = [{ name: 'Intro', startSec: 0, endSec: 0.1 }];
    const worker = mockWorker(t, '--split-stdin', (payload) => {
      assert.equal(payload.sourceStorageKey, stagedKey);
      assert.deepEqual(payload.regions, regions);
      return { splitId: payload.splitId, durationSec: 0.5 };
    });

    const result = await WorkbenchService.splitAudio({ userId, sourceStorageKey: stagedKey, regions });

    assert.equal(result.totalAssets, 0);
    assert.equal(result.tokensCharged, 3);
    assert.equal(result.walletBalance, 17);
    assert.deepEqual(result.assets, []);
    assert.deepEqual(records.get(`workbench:split:${result.splitId}`), {
      splitId: result.splitId, userId, sourceFileName: 'Take.mp3', sourceFormat: result.sourceFormat, assets: []
    });
    assert.equal(debit.mock.callCount(), 1);
    assert.equal(worker.mock.callCount(), 1);
    assert.ok(storage.mock.calls.at(-1).arguments[0] instanceof DeleteObjectCommand);
    await assert.rejects(
      WorkbenchService.downloadSplitZip(result.splitId, userId),
      hasStatus(400, /belum tersedia untuk diunduh/)
    );
  });

  it('rejects a buffered ZIP and removes temporary files if a transcoding response omits items', async (t) => {
    const storageKey = `workbench/${userId}/${jobId}/vocals.flac`;
    mockRedis(t, new Map([[jobKey, {
      jobId, userId, status: 'COMPLETED', fileName: 'Take.mp3', stems: [{ name: 'vocals', storageKey }]
    }]]));
    let outputPath;
    const worker = mockWorker(t, '--export-stdin', async ({ items }) => {
      assert.equal(items.length, 1);
      assert.equal(items[0].sourceStorageKey, storageKey);
      assert.equal(items[0].targetFormat, 'wav24');
      outputPath = items[0].outputPath;
      await fs.writeFile(outputPath, 'partial export');
      return {};
    });

    await assert.rejects(
      WorkbenchService.downloadJobZip(jobId, userId, 'wav24'),
      hasStatus(502, /^Worker tidak mengembalikan hasil ekspor audio$/)
    );
    assert.equal(worker.mock.callCount(), 1);
    assert.ok(outputPath);
    await assert.rejects(fs.access(dirname(outputPath)), { code: 'ENOENT' });
  });

  it('leaves the Studio session uncreated when a saved stem has lost its object reference', async (t) => {
    mockRedis(t, new Map([[jobKey, {
      jobId, userId, status: 'COMPLETED', fileName: 'Take.mp3', stems: [{ name: 'vocals', durationSec: 0.5 }]
    }]]));
    const missingSource = Object.assign(new Error('Missing source object'), { name: 'NoSuchKey' });
    const copy = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof CopyObjectCommand);
      assert.match(command.input.Key, /^sessions\/[^/]+\/raw\/vocals\.flac$/);
      throw missingSource;
    });
    const transaction = prisma.$transaction;
    let transactionCalls = 0;
    prisma.$transaction = async () => { transactionCalls += 1; };
    t.after(() => { prisma.$transaction = transaction; });

    await assert.rejects(WorkbenchService.sendJobToSession(jobId, userId), (error) => error === missingSource);

    assert.equal(copy.mock.callCount(), 1);
    assert.equal(transactionCalls, 0);
  });
});
