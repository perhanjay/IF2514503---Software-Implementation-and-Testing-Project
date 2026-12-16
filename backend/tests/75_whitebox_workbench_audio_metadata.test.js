import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { parseBuffer } from 'music-metadata';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { WalletService } from '../src/services/walletService.js';
import { WorkbenchService } from '../src/services/workbenchService.js';

async function checkStagedFlac(t, bitsPerSample, encodedFlac) {
  const userId = 'workbench-flac-metadata-user';
  const sourceStorageKey = `workbench/${userId}/staging/Padded.flac`;
  const inspectionBytes = 512 * 1024;
  const flac = Buffer.from(encodedFlac, 'base64');
  const streamInfo = flac.subarray(0, 42);
  streamInfo[4] = 0; // STREAMINFO is followed by a final PADDING block.
  const padding = Buffer.alloc(inspectionBytes - streamInfo.length);
  padding[0] = 0x81; // Final metadata block, type PADDING.
  padding.writeUIntBE(padding.length - 4, 1, 3);
  const audio = Buffer.concat([streamInfo, padding, flac.subarray(streamInfo.length)]);
  const headerBytes = Uint8Array.from(audio.subarray(0, inspectionBytes));
  const fullMetadata = await parseBuffer(audio);
  assert.equal(fullMetadata.format.duration, 0.25);
  assert.equal(fullMetadata.format.bitsPerSample, bitsPerSample);
  assert.ok(fullMetadata.format.bitrate > 0);
  const rangeMetadata = await parseBuffer(headerBytes, { size: audio.length });
  assert.equal(rangeMetadata.format.duration, fullMetadata.format.duration);
  assert.equal(rangeMetadata.format.bitsPerSample, bitsPerSample);
  assert.equal(rangeMetadata.format.bitrate, 0);

  const reads = [];
  t.mock.method(s3Client, 'send', async (command) => {
    assert.equal(command.input.Bucket, BUCKET_NAME);
    assert.equal(command.input.Key, sourceStorageKey);
    if (command instanceof HeadObjectCommand) return { ContentLength: audio.length };
    if (command instanceof GetObjectCommand) {
      reads.push(command.input.Range);
      // The metadata reader also accepts byte-array bodies from storage adapters.
      return { Body: command.input.Range ? headerBytes : audio };
    }
    assert.ok(command instanceof DeleteObjectCommand);
    return {};
  });

  const previousRedisStatus = redis.status;
  redis.status = 'ready';
  t.after(() => { redis.status = previousRedisStatus; });
  t.mock.method(redis, 'set', async () => 'OK');
  t.mock.method(WalletService, 'ensureSufficientBalance', async () => {});
  t.mock.method(WalletService, 'debitWithBalanceCheck', async () => ({ wallet: { balance: 17 } }));

  const workerUrl = 'http://workbench-flac-metadata.test';
  const workerSettings = { PYTHON_WORKER_MODE: 'daemon', PYTHON_WORKER_URL: workerUrl };
  for (const [key, value] of Object.entries(workerSettings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${workerUrl}/run`);
    const { mode, payload } = JSON.parse(options.body);
    assert.equal(mode, '--split-stdin');
    assert.equal(payload.sourceStorageKey, sourceStorageKey);
    return Response.json({ assets: [{
      name: 'Intro',
      storageKey: `workbench/${userId}/split-${payload.splitId}/Intro.flac`,
      durationSec: 0.1
    }] });
  });

  const result = await WorkbenchService.splitAudio({
    userId,
    sourceStorageKey,
    regions: [{ name: 'Intro', startSec: 0, endSec: 0.1 }]
  });

  assert.deepEqual(reads, [`bytes=0-${inspectionBytes - 1}`]);
  assert.equal(result.sourceFileName, 'Padded.flac');
  assert.deepEqual(result.sourceFormat, {
    container: 'flac', targetFormat: `flac${bitsPerSample}`, bitrateKbps: null,
  });
}

// FFmpeg-encoded 48 kHz mono silence (0.25 s), with only STREAMINFO and audio frames.
it('identifies a staged 16-bit FLAC from a metadata-only range response', async (t) => {
  await checkStagedFlac(t, 16, 'ZkxhQ4AAACISABIAAAALAAANC7gA8AAALuDDDD+Z7r53pQy9HvbvFaNL//haCACBAAAAK4j/+FoIAYYAAABH8P/4eggCCt+AAAAAWIY=');
});

it('identifies a staged 24-bit FLAC from a metadata-only range response', async (t) => {
  await checkStagedFlac(t, 24, 'ZkxhQ4AAACISABIAAAAMAAAOC7gBcAAALuAx0r212GkNtRrRGCL0xhZU//haDADVAAAAAJTa//haDAHSAAAAAO2y//h6DAIK39gAAAAABBM=');
});
