import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buffer as readStream } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { CopyObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { WorkbenchService } from '../src/services/workbenchService.js';

const userId = 'workbench-whitebox-user';
const jobId = 'dcbcb5bd-a024-423f-93ea-9dccb2ec7ed5';
const splitId = '92386287-6123-48ff-9d2b-d1e501def291';
const stagedKey = `workbench/${userId}/staging/take.wav`;
const limitBytes = 100 * 1024 * 1024;

function useRedisRecord(t, key, record) {
  const status = redis.status;
  redis.status = 'ready';
  t.after(() => { redis.status = status; });
  t.mock.method(redis, 'get', async (requestedKey) => {
    assert.equal(requestedKey, key);
    return JSON.stringify(record);
  });
}

function mockExportWorker(t, exportItems) {
  const settings = { PYTHON_WORKER_MODE: 'daemon', PYTHON_WORKER_URL: 'http://workbench-worker.test' };
  for (const [name, value] of Object.entries(settings)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  let request;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, ...JSON.parse(options.body) };
    return exportItems(request.payload.items);
  });
  return () => request;
}

function assertStatus(statusCode, message) {
  return (error) => error.statusCode === statusCode && message.test(error.message);
}

describe('Workbench upload and storage recovery', () => {
  it('normalizes upload aliases, derives the MIME type and signs a sanitized staging key', async (t) => {
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof HeadBucketCommand);
      assert.equal(command.input.Bucket, BUCKET_NAME);
      return {};
    });

    for (const [name, safeName, contentType] of [
      ['  Mix #1.FLAC  ', 'Mix__1.FLAC', 'audio/flac'],
      ['Master 2.MP3', 'Master_2.MP3', 'audio/mpeg']
    ]) {
      const upload = await WorkbenchService.initUpload(userId, { name, size: '4096' });
      const url = new URL(upload.uploadUrl);
      assert.equal(upload.storageKey, `workbench/${userId}/staging/${upload.uploadId}-${safeName}`);
      assert.ok(url.pathname.endsWith(`/${upload.storageKey}`));
      assert.equal(url.searchParams.get('X-Amz-Expires'), '3600');
      assert.ok(url.searchParams.get('X-Amz-Signature'));
      assert.equal(upload.contentType, contentType);
    }

    const custom = await WorkbenchService.initUpload(userId, {
      fileName: 'render.wav', fileSize: 4096, contentType: ' AUDIO/PCM '
    });
    assert.equal(custom.contentType, 'audio/pcm');

    for (const [input, message] of [
      [{ name: 42, size: 4096 }, /Format berkas tidak didukung/],
      [{ name: 'render.wav', size: 4096, mimeType: 'text/plain' }, /Format berkas tidak didukung/],
      [{ name: 'render.wav', size: 'unknown' }, /Ukuran berkas audio tidak valid/]
    ]) {
      await assert.rejects(WorkbenchService.initUpload(userId, input), assertStatus(400, message));
    }
    assert.equal(storage.mock.callCount(), 3);
  });

  it('rejects oversized disk uploads using the actual file length and removes the temporary file', async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-workbench-upload-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'too-large.wav');
    await fs.writeFile(filePath, Buffer.alloc(0));
    await fs.truncate(filePath, limitBytes + 1);
    const checkBalance = t.mock.method(WalletService, 'ensureSufficientBalance', async () => {
      assert.fail('Oversized upload reached billing');
    });

    await assert.rejects(WorkbenchService.startSeparation(userId, {
      originalname: 'too-large.wav', path: filePath, size: 1
    }), assertStatus(400, /100 MB/));
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
    assert.equal(checkBalance.mock.callCount(), 0);
  });

  it('distinguishes missing staged objects, invalid sizes and unrelated S3 failures before billing', async (t) => {
    const transportError = new Error('S3 HEAD connection reset');
    let headResponse;
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof HeadObjectCommand);
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: stagedKey });
      return headResponse();
    });
    const checkBalance = t.mock.method(WalletService, 'ensureSufficientBalance', async () => {
      assert.fail('Invalid staged object reached billing');
    });

    const startStaged = (body = {}) => WorkbenchService.startSeparation(userId, null, {
      sourceStorageKey: stagedKey,
      ...body
    });
    await assert.rejects(startStaged({ fileName: 'take.txt' }), assertStatus(400, /Format berkas tidak didukung/));
    assert.equal(storage.mock.callCount(), 0);

    for (const error of [
      Object.assign(new Error('Absent object'), { name: 'NoSuchKey' }),
      Object.assign(new Error('Absent object'), { $metadata: { httpStatusCode: 404 } })
    ]) {
      headResponse = () => { throw error; };
      await assert.rejects(startStaged(), assertStatus(400, /belum selesai diunggah/));
    }

    headResponse = () => { throw transportError; };
    await assert.rejects(startStaged(), (error) => error === transportError);

    for (const [head, message] of [
      [{}, /audio kosong/],
      [{ ContentLength: 0 }, /audio kosong/],
      [{ ContentLength: 'unknown' }, /audio kosong/],
      [{ ContentLength: limitBytes + 1 }, /100 MB/]
    ]) {
      headResponse = () => head;
      await assert.rejects(startStaged(), assertStatus(400, message));
    }
    assert.equal(checkBalance.mock.callCount(), 0);
  });

  it('preserves the missing-content validation error reported by staged metadata inspection', async (t) => {
    t.mock.method(s3Client, 'send', async (command) => {
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: stagedKey });
      if (command instanceof HeadObjectCommand) return { ContentLength: 4096 };
      assert.ok(command instanceof GetObjectCommand);
      return {};
    });
    const checkBalance = t.mock.method(WalletService, 'ensureSufficientBalance', async () => {
      assert.fail('Missing audio contents reached billing');
    });

    await assert.rejects(WorkbenchService.startSeparation(userId, null, { sourceStorageKey: stagedKey }),
      assertStatus(400, /tidak memiliki konten yang dapat dibaca/));
    assert.equal(checkBalance.mock.callCount(), 0);
  });
});

describe('Workbench export recovery', () => {
  it('reports a missing first ZIP entry before returning a stream and a missing later entry through the stream', async (t) => {
    const key = `workbench/${userId}/split-${splitId}`;
    const firstKey = `${key}/first.flac`;
    const lastKey = `${key}/last.flac`;
    useRedisRecord(t, `workbench:split:${splitId}`, {
      splitId, userId, sourceFileName: 'Recording.wav',
      assets: [{ name: 'first', storageKey: firstKey }, { name: 'last', storageKey: lastKey }]
    });
    let missingKey = firstKey;
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof GetObjectCommand);
      assert.equal(command.input.Bucket, BUCKET_NAME);
      if (command.input.Key === firstKey && missingKey === firstKey) {
        throw Object.assign(new Error('Missing first entry'), { name: 'NoSuchKey' });
      }
      if (command.input.Key === lastKey && missingKey === lastKey) {
        throw Object.assign(new Error('Missing later entry'), { $metadata: { httpStatusCode: 404 } });
      }
      assert.equal(command.input.Key, firstKey);
      return { Body: Buffer.from('first audio entry') };
    });

    const notFound = assertStatus(404, /Berkas audio tidak ditemukan/);
    await assert.rejects(WorkbenchService.downloadSplitZip(splitId, userId, 'flac24', { stream: true }), notFound);
    assert.equal(storage.mock.callCount(), 1);

    missingKey = lastKey;
    const { filename, stream, resolvedFormat } = await WorkbenchService.downloadSplitZip(splitId, userId, 'flac24', { stream: true });
    assert.equal(filename, 'Polaris_Workbench_Recording_Assets.zip');
    assert.equal(resolvedFormat, 'flac24');
    await assert.rejects(readStream(stream), notFound);
    assert.deepEqual(storage.mock.calls.map(({ arguments: [command] }) => command.input.Key), [firstKey, firstKey, lastKey]);
  });

  it('keeps buffered direct-export storage failures distinct from missing keys', async (t) => {
    const storageKey = `workbench/${userId}/take.flac`;
    const transportError = new Error('S3 GET connection reset');
    let storageError = Object.assign(new Error('Object missing'), { $metadata: { httpStatusCode: 404 } });
    t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof GetObjectCommand);
      assert.deepEqual(command.input, { Bucket: BUCKET_NAME, Key: storageKey });
      throw storageError;
    });

    await assert.rejects(WorkbenchService.exportStorageObject(userId, { storageKey, format: '' }),
      assertStatus(404, /Berkas audio tidak ditemukan/));
    storageError = transportError;
    await assert.rejects(WorkbenchService.exportStorageObject(userId, { storageKey, format: 'flac24' }),
      (error) => error === transportError);
  });

  it('returns buffered FLAC16 ZIPs when older job and worker replies omit filenames and extensions', async (t) => {
    const storageKey = `workbench/${userId}/${jobId}/vocals`;
    useRedisRecord(t, `workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED', sourceFormat: { targetFormat: 'flac16', bitrateKbps: null },
      stems: [{ name: 'vocals', storageKey, durationSec: 1 }]
    });
    const getRequest = mockExportWorker(t, async ([item]) => {
      await fs.writeFile(item.outputPath, 'transcoded vocals');
      return Response.json({ items: [{ outputPath: item.outputPath }] });
    });

    const result = await WorkbenchService.downloadJobZip(jobId, userId);
    const { url, mode, payload: { items: [workerItem] } } = getRequest();
    assert.equal(url, 'http://workbench-worker.test/run');
    assert.equal(mode, '--export-stdin');
    assert.deepEqual(workerItem, {
      name: 'vocals', sourceStorageKey: storageKey, fileName: 'vocals.flac',
      targetFormat: 'flac16', bitrateKbps: null, outputPath: workerItem.outputPath
    });
    assert.equal(path.basename(workerItem.outputPath), '0_vocals.flac');
    assert.equal(result.filename, 'Polaris_Workbench_Workbench_Stems.zip');
    assert.equal(result.resolvedFormat, 'flac16');
    const [entry] = new AdmZip(result.buffer).getEntries();
    assert.equal(entry.entryName, 'vocals.flac');
    assert.equal(entry.getData().toString(), 'transcoded vocals');
  });

  it('removes partially written export files when transcoding fails', async (t) => {
    const storageKey = `workbench/${userId}/${jobId}/vocals.flac`;
    useRedisRecord(t, `workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED', fileName: 'Take.wav',
      stems: [{ name: 'vocals', storageKey, durationSec: 1 }]
    });
    const getRequest = mockExportWorker(t, async ([item]) => {
      await fs.writeFile(item.outputPath, 'partial audio');
      return Response.json({ error: 'Invalid source audio' }, { status: 400 });
    });

    await assert.rejects(WorkbenchService.downloadJobZip(jobId, userId, 'wav24'),
      assertStatus(400, /Invalid source audio/));
    const [item] = getRequest().payload.items;
    assert.equal(item.targetFormat, 'wav24');
    assert.equal(item.sourceStorageKey, storageKey);
    await assert.rejects(fs.stat(path.dirname(item.outputPath)), { code: 'ENOENT' });
  });
});

describe('Workbench legacy job records', () => {
  it('returns stable defaults and falls back to the stem audio when original and preview objects are unavailable', async (t) => {
    const key = `workbench/${userId}/${jobId}`;
    useRedisRecord(t, `workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED', fileName: 'Recording.wav',
      stems: [
        { name: 'vocals', storageKey: `${key}/vocals.flac`, durationSec: 2 },
        { name: 'bass', storageKey: `${key}/bass.flac`, durationSec: 1, isTrimmed: true, originalStorageKey: `${key}/raw_bass.flac`, originalDurationSec: 2 },
        { name: 'drums', storageKey: `${key}/drums.flac`, durationSec: 1, isTrimmed: true }
      ]
    });

    const status = await WorkbenchService.getJobStatus(jobId, userId);
    assert.equal(status.sourceFormat, null);
    assert.equal(status.progress, 0);
    assert.equal(status.stepMessage, '');
    assert.equal(status.tokenCost, 5);
    const [vocals, bass, drums] = status.stems;
    assert.equal(vocals.previewStorageKey, null);
    assert.equal(vocals.previewAudioUrl, vocals.audioUrl);
    assert.equal(vocals.originalAudioUrl, vocals.audioUrl);
    assert.equal(vocals.originalDurationSec, 2);
    assert.equal(vocals.isTrimmed, false);
    assert.ok(new URL(bass.originalAudioUrl).pathname.endsWith('/raw_bass.flac'));
    assert.equal(bass.originalDurationSec, 2);
    assert.equal(bass.isTrimmed, true);
    assert.equal(drums.originalAudioUrl, drums.audioUrl);
  });

  it('still creates a Studio session when its legacy source has no extension and its preview copy fails', async (t) => {
    const storageKey = `workbench/${userId}/${jobId}/vocals`;
    const previewStorageKey = `${storageKey}-preview.mp3`;
    useRedisRecord(t, `workbench:job:${jobId}`, {
      jobId, userId, status: 'COMPLETED',
      stems: [{ name: 'vocals', storageKey, previewStorageKey }]
    });
    const copies = t.mock.method(s3Client, 'send', async (command) => {
      assert.ok(command instanceof CopyObjectCommand);
      if (command.input.CopySource === `${BUCKET_NAME}/${previewStorageKey}`) throw new Error('Preview missing');
      return {};
    });
    const transaction = prisma.$transaction;
    prisma.$transaction = async (fn) => fn({
      session: { create: async ({ data }) => ({ ...data, tracks: data.tracks.create }) }
    });
    t.after(() => { prisma.$transaction = transaction; });

    const { session } = await WorkbenchService.sendJobToSession(jobId, userId, { title: '  ' });
    const [track] = session.tracks;
    assert.match(session.title, /^Workbench Session .+/);
    assert.equal(session.status, 'READY');
    assert.equal(track.fileName, 'vocals.flac');
    assert.equal(track.rawPreviewKey, null);
    assert.equal(track.durationSec, null);
    assert.equal(track.originalStorageKey, `sessions/${session.id}/raw/vocals.flac`);
    assert.deepEqual(copies.mock.calls.map(({ arguments: [command] }) => command.input), [
      { Bucket: BUCKET_NAME, CopySource: `${BUCKET_NAME}/${storageKey}`, Key: track.originalStorageKey },
      { Bucket: BUCKET_NAME, CopySource: `${BUCKET_NAME}/${previewStorageKey}`, Key: `sessions/${session.id}/preview/raw_${track.id}.mp3` }
    ]);
  });
});
