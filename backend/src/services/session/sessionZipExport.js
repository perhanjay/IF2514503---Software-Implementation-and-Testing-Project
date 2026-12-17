import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import path from 'path';
import prisma from '../../config/prisma.js';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createStreamingZip, collectZipBuffer, s3BodyToArchiveSource } from '../../utils/zipStream.js';
import { createUploadStatusError, assertSessionReadyForProcessing, createUploadBadRequest, isValidUuid } from './sessionValidation.js';
import { S3_CONCURRENCY, isMissingStorageObject, unavailableRepairMaster, findAvailableRepairMasters } from './sessionStorage.js';

const SESSION_EXPORT_FORMATS = new Set(['auto', 'flac24', 'wav24', 'mp3_320']);
const SESSION_EXPORT_META = {
  flac24: { ext: '.flac', mime: 'audio/flac' },
  wav24: { ext: '.wav', mime: 'audio/wav' },
  mp3_320: { ext: '.mp3', mime: 'audio/mpeg' }
};

/** Finish building the ZIP in temporary storage before returning a stream. */
async function stageRepairZip(zipEntries, signal) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-export-'));
  const zipPath = path.join(directory, 'stems.zip');
  /** Delete the temporary directory for the staged ZIP. */
  const cleanup = () => fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  try {
    // Finish the archive first so a failed storage read can still return an HTTP error.
    await pipeline(createStreamingZip(zipEntries), fsSync.createWriteStream(zipPath), { signal });
    signal?.throwIfAborted();
    const archive = fsSync.createReadStream(zipPath);
    archive.once('close', cleanup);
    return archive;
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Build the requested ZIP from repaired masters, retrying if a newer repair replaced them.
 * See UC-17.
 */
export async function downloadSessionRepairedZip(sessionId, userId, stream, format, signal) {
  if (!isValidUuid(sessionId)) {
    const err = new Error('Sesi tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  const normalizedFormat = String(format || 'auto').trim().toLowerCase();
  if (!SESSION_EXPORT_FORMATS.has(normalizedFormat)) {
    throw createUploadBadRequest('Format ekspor tidak valid. Gunakan: auto, flac24, wav24, atau mp3_320');
  }

  /** Reload the session and its tracks to get the latest master keys. */
  const loadSession = () => prisma.session.findUnique({
    where: { id: sessionId },
    include: { tracks: true }
  });
  const session = await loadSession();

  if (!session) {
    const err = new Error('Sesi tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  if (session.userId !== userId) {
    const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
    err.statusCode = 403;
    throw err;
  }

  try {
    return await buildRepairedZip(session, normalizedFormat, { stream, signal });
  } catch (err) {
    if (signal?.aborted || err.code !== 'REPAIR_MASTER_UNAVAILABLE') throw err;

    const current = await loadSession();
    if (current?.status !== 'REPAIRED' || current.userId !== userId) throw err;

    // A newer repair may have removed the objects that were selected for this export.
    const previousKeys = new Map(session.tracks.map((track) => [track.id, track.repairedStorageKey]));
    const sameMasters = current.tracks.length === previousKeys.size && current.tracks.every((track) =>
      previousKeys.has(track.id) && previousKeys.get(track.id) === track.repairedStorageKey
    );
    if (sameMasters) throw err;

    return buildRepairedZip(current, normalizedFormat, { stream, signal });
  }
}

/** Collect the repaired masters, convert them if needed, and package every track. */
async function buildRepairedZip(session, normalizedFormat, { stream, signal }) {
  signal?.throwIfAborted();
  assertSessionReadyForProcessing(session);
  if (session.status !== 'REPAIRED') {
    const err = new Error('Sesi belum melalui proses perbaikan audio');
    err.statusCode = 400;
    throw err;
  }

  if (!session.tracks || session.tracks.length === 0) {
    const err = new Error('Sesi belum memiliki berkas trek audio untuk diunduh');
    err.statusCode = 400;
    throw err;
  }

  // Verify that each repaired stem can be loaded before choosing an export path.
  const masters = await findAvailableRepairMasters(session.tracks, signal);
  if (masters.some((key) => !key)) {
    throw unavailableRepairMaster();
  }

  const usedNames = new Set();
  const preparedTracks = session.tracks.map((track, index) => {
    const storageKey = masters[index];
    const storedExt = path.extname(storageKey).toLowerCase();
    let baseName = path.basename(track.fileName || `track_${track.id}.wav`);
    if (!baseName.startsWith('FIXED_')) {
      baseName = `FIXED_${baseName}`;
    }
    const stemBase = path.basename(baseName, path.extname(baseName) || '.wav');
    return { track, storageKey, storedExt, stemBase };
  });

  const explicitTarget = normalizedFormat === 'auto' ? null : normalizedFormat;
  const allMatchStoredFlac = preparedTracks.every((item) => item.storedExt === '.flac');
  const allMatchStoredWav = preparedTracks.every((item) => item.storedExt === '.wav');

  const shouldDirectStream =
    normalizedFormat === 'auto' ||
    (explicitTarget === 'flac24' && allMatchStoredFlac) ||
    (explicitTarget === 'wav24' && allMatchStoredWav);

  const safeTitle = (session.title || 'Session').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
  const filename = `Polaris_Session_${safeTitle}_Repaired.zip`;

  /** Give each ZIP entry a unique name when tracks have matching names. */
  const deduplicateEntryName = (desiredName) => {
    let candidate = desiredName;
    let counter = 1;
    while (usedNames.has(candidate)) {
      const ext = path.extname(desiredName) || '.flac';
      const namePart = path.basename(desiredName, ext);
      candidate = `${namePart}_${counter}${ext}`;
      counter += 1;
    }
    usedNames.add(candidate);
    return candidate;
  };

  if (shouldDirectStream) {
    const zipEntries = preparedTracks.map((item) => {
      const fallbackExt = path.extname(item.track.fileName || '') || '.wav';
      const ext = item.storedExt || fallbackExt;
      const zipEntryName = deduplicateEntryName(`${item.stemBase}${ext}`);
      return {
        name: zipEntryName,
        /** Open a repaired master lazily when the ZIP needs that entry. */
        loadSource: async () => {
          try {
            const { Body } = await s3Client.send(
              new GetObjectCommand({ Bucket: BUCKET_NAME, Key: item.storageKey }), { abortSignal: signal }
            );
            return await s3BodyToArchiveSource(Body);
          } catch (err) {
            if (isMissingStorageObject(err)) throw unavailableRepairMaster();
            throw err;
          }
        }
      };
    });

    if (stream) {
      return {
        filename,
        stream: await stageRepairZip(zipEntries, signal)
      };
    }

    const zipBuffer = await collectZipBuffer(zipEntries);
    return {
      filename,
      buffer: zipBuffer
    };
  }

  const spec = SESSION_EXPORT_META[explicitTarget] || SESSION_EXPORT_META.flac24;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-session-export-'));
  try {
    const workerItems = preparedTracks.map((item, idx) => {
      const zipEntryName = deduplicateEntryName(`${item.stemBase}${spec.ext}`);
      const entryBase = path.basename(zipEntryName, spec.ext);
      return {
        name: entryBase,
        sourceStorageKey: item.storageKey,
        outputPath: path.join(tmpDir, `${idx}_${zipEntryName}`),
        targetFormat: explicitTarget,
        bitrateKbps: explicitTarget === 'mp3_320' ? 320 : null,
        fileName: item.track.fileName || `${entryBase}${item.storedExt || '.wav'}`
      };
    });

    const result = await runPythonWorker({ items: workerItems }, '--export-stdin', 180000);
    signal?.throwIfAborted();
    // Check the conversion output before packaging it as a successful download.
    const outItems = result?.items;
    if (!Array.isArray(outItems) || outItems.length !== workerItems.length) {
      throw createUploadStatusError('Hasil konversi audio tidak lengkap untuk sesi ini', 502);
    }

    const returnedPaths = new Set(outItems.map((item) => item?.outputPath));
    if (workerItems.some(({ outputPath }) => !returnedPaths.has(outputPath))) {
      throw createUploadStatusError('Hasil konversi audio tidak lengkap untuk sesi ini', 502);
    }

    // Resolve every output before sending ZIP headers or opening any entry streams.
    await runWithConcurrency(workerItems, S3_CONCURRENCY, async ({ outputPath }) => {
      const file = await fs.lstat(outputPath).catch(() => null);
      if (!file?.isFile() || file.size === 0) {
        throw createUploadStatusError('Hasil konversi audio tidak lengkap untuk sesi ini', 502);
      }
    });

    /** Remove temporary export files after archiving or failure. */
    const onCleanup = () => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    const zipEntries = workerItems.map(({ name, outputPath }) => ({
      name: `${name}${spec.ext}`,
      /** Open a converted audio file when the ZIP needs that entry. */
      loadSource: () => fsSync.createReadStream(outputPath)
    }));

    if (stream) {
      return {
        filename,
        stream: createStreamingZip(zipEntries, { onCleanup })
      };
    }

    try {
      const zipBuffer = await collectZipBuffer(zipEntries);
      return { filename, buffer: zipBuffer };
    } finally {
      await onCleanup();
    }
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
