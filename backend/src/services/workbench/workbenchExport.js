import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createStreamingZip, collectZipBuffer, s3BodyToArchiveSource } from '../../utils/zipStream.js';
import { STEM_NAMES, createHttpError, sanitizeFileName } from './workbenchValidation.js';
import { getJobRecord, getSplitRecord } from './workbenchRecords.js';

const REQUESTED_EXPORT_FORMATS = new Set(['auto', 'flac24', 'wav24', 'mp3_320']);

const RESOLVED_FORMAT_META = {
  wav24: { ext: '.wav', mime: 'audio/wav' },
  wav16: { ext: '.wav', mime: 'audio/wav' },
  flac24: { ext: '.flac', mime: 'audio/flac' },
  flac16: { ext: '.flac', mime: 'audio/flac' },
  mp3: { ext: '.mp3', mime: 'audio/mpeg' },
  mp3_320: { ext: '.mp3', mime: 'audio/mpeg' }
};

/** Choose the output format, filename extension, and audio settings from the export request. */
function resolveExportSpec(requestedFormat = 'auto', sourceFormat = null) {
  const normalized = String(requestedFormat || 'auto').trim().toLowerCase();
  if (!REQUESTED_EXPORT_FORMATS.has(normalized)) {
    throw createHttpError(400, 'Format unduhan tidak didukung. Pilih auto, flac24, wav24, atau mp3_320');
  }

  let targetFormat = normalized;
  let bitrateKbps = normalized === 'mp3_320' ? 320 : null;

  // Use the source format to guide automatic export.
  if (normalized === 'auto') {
    const srcTarget = sourceFormat?.targetFormat;
    if (srcTarget === 'mp3') {
      targetFormat = 'mp3';
      bitrateKbps = Math.min(320, Math.max(192, Number(sourceFormat?.bitrateKbps) || 320));
    } else if (srcTarget === 'flac16') {
      targetFormat = 'flac16';
    } else {
      targetFormat = 'flac24';
    }
  }

  const meta = RESOLVED_FORMAT_META[targetFormat] || RESOLVED_FORMAT_META.flac24;
  return {
    requestedFormat: normalized,
    targetFormat,
    bitrateKbps,
    ext: meta.ext,
    mime: meta.mime
  };
}

/** Check whether the stored files can be reused without transcoding. */
function itemsAlreadyMatchTargetFormat(items, spec) {
  if (spec.targetFormat !== 'flac24' && spec.targetFormat !== 'wav24') {
    return false;
  }
  return items.length > 0 && items.every((item) => String(item.sourceStorageKey || '').toLowerCase().endsWith(spec.ext));
}

/** Send conversion tasks to Python and require an export result. */
async function runExportWorker(items) {
  const result = await runPythonWorker({ items }, '--export-stdin', 180000);
  const output = result?.items;
  if (!Array.isArray(output) || output.length === 0) {
    throw createHttpError(502, 'Worker tidak mengembalikan hasil ekspor audio');
  }
  return output;
}

/** Build a Workbench ZIP as a download stream or buffer. */
async function buildStreamingOrBufferedAudioZip(items, spec, rawSourceName, suffix, { stream = false } = {}) {
  const baseName = path.basename(rawSourceName || 'Workbench', path.extname(rawSourceName || ''));
  const safeTitle = sanitizeFileName(baseName) || 'Workbench';
  const filename = `Polaris_Workbench_${safeTitle}_${suffix}.zip`;

  let entries;
  let onCleanup = null;

  if (itemsAlreadyMatchTargetFormat(items, spec)) {
    /** Open an audio object and adapt it for the ZIP archive. */
    const fetchItemSource = async (item) => {
      try {
        const s3Res = await s3Client.send(
          new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: item.sourceStorageKey
          })
        );
        return await s3BodyToArchiveSource(s3Res.Body);
      } catch (err) {
        if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
          throw createHttpError(404, 'Berkas audio tidak ditemukan di penyimpanan');
        }
        throw err;
      }
    };

    // Prime the first entry before starting the HTTP stream so storage errors surface as JSON status codes.
    const firstSource = items.length > 0 ? await fetchItemSource(items[0]) : null;
    entries = items.map((item, idx) =>
      idx === 0
        ? { name: `${item.name}${spec.ext}`, source: firstSource }
        : { name: `${item.name}${spec.ext}`, /* Open the remaining ZIP entry only when the archiver needs it. */ loadSource: () => fetchItemSource(item) }
    );
  } else {
    // Keep ZIP conversion files isolated to this request and clean them when the archive finishes.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-export-'));
    try {
      const workerItems = items.map((item, idx) => ({
        name: item.name,
        sourceStorageKey: item.sourceStorageKey,
        outputPath: path.join(tmpDir, `${idx}_${sanitizeFileName(item.name || 'audio')}${spec.ext}`),
        targetFormat: spec.targetFormat,
        bitrateKbps: spec.bitrateKbps,
        fileName: item.fileName || `${item.name || 'audio'}.flac`
      }));

      const outItems = await runExportWorker(workerItems);
      /** Remove the temporary export directory when the ZIP work ends. */
      onCleanup = () => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      entries = outItems.map((entry, idx) => ({
        name: `${entry.name || workerItems[idx].name}${entry.ext || spec.ext}`,
        source: fsSync.createReadStream(entry.outputPath)
      }));
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  if (stream) {
    return {
      filename,
      stream: createStreamingZip(entries, { onCleanup }),
      resolvedFormat: spec.targetFormat
    };
  }

  const buffer = await collectZipBuffer(entries, { onCleanup });
  return {
    filename,
    buffer,
    resolvedFormat: spec.targetFormat
  };
}

/** Read a stored audio object into memory for a single-file download. */
async function fetchS3Buffer(storageKey) {
  try {
    const s3Res = await s3Client.send(
      new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: storageKey
      })
    );
    const byteArray = await s3Res.Body.transformToByteArray();
    return Buffer.from(byteArray);
  } catch (err) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      throw createHttpError(404, 'Berkas audio tidak ditemukan di penyimpanan');
    }
    throw err;
  }
}

/** Reuse matching audio or convert the requested items in temporary storage. */
async function transcodeStorageItems(items, spec) {
  if (itemsAlreadyMatchTargetFormat(items, spec)) {
    return Promise.all(
      items.map(async (item) => ({
        name: item.name,
        ext: spec.ext,
        mime: spec.mime,
        buffer: await fetchS3Buffer(item.sourceStorageKey)
      }))
    );
  }

  // Keep single-file conversion outputs isolated from other requests.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'polaris-export-'));
  try {
    const workerItems = items.map((item, idx) => ({
      name: item.name,
      sourceStorageKey: item.sourceStorageKey,
      outputPath: path.join(tmpDir, `${idx}_${sanitizeFileName(item.name || 'audio')}${spec.ext}`),
      targetFormat: spec.targetFormat,
      bitrateKbps: spec.bitrateKbps,
      fileName: item.fileName || `${item.name || 'audio'}.wav`
    }));

    const outItems = await runExportWorker(workerItems);
    return Promise.all(
      outItems.map(async (entry, idx) => ({
        name: entry.name || workerItems[idx].name,
        ext: entry.ext || spec.ext,
        mime: entry.mime || spec.mime,
        buffer: await fs.readFile(entry.outputPath)
      }))
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Package the completed split assets for the owner. */
export async function downloadSplitZip(splitId, userId, format, stream) {
  const split = await getSplitRecord(splitId);
  if (split.userId !== userId) {
    throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik aset pemecahan ini');
  }
  if (!Array.isArray(split.assets) || split.assets.length === 0) {
    throw createHttpError(400, 'Aset hasil pemecahan belum tersedia untuk diunduh');
  }

  const spec = resolveExportSpec(format, split.sourceFormat);
  return buildStreamingOrBufferedAudioZip(
    split.assets.map((asset) => ({
      name: asset.name,
      sourceStorageKey: asset.storageKey,
      fileName: asset.fileName || `${asset.name}${path.extname(asset.storageKey || '') || '.flac'}`
    })),
    spec,
    split.sourceFileName,
    'Assets',
    { stream }
  );
}

/** Package the completed separated stems for the owner. */
export async function downloadJobZip(jobId, userId, format, stream) {
  const job = await getJobRecord(jobId);
  if (job.userId !== userId) {
    throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
  }
  if (job.status !== 'COMPLETED' || !Array.isArray(job.stems) || job.stems.length === 0) {
    throw createHttpError(400, 'Stem hasil pemisahan belum tersedia untuk diunduh');
  }

  const spec = resolveExportSpec(format, job.sourceFormat);
  return buildStreamingOrBufferedAudioZip(
    job.stems.map((stem) => ({
      name: stem.name,
      sourceStorageKey: stem.storageKey,
      fileName: stem.fileName || `${stem.name}${path.extname(stem.storageKey || '') || '.flac'}`
    })),
    spec,
    job.fileName,
    'Stems',
    { stream }
  );
}

/** Export a selected stem from a completed separation job. */
export async function downloadJobStem(jobId, userId, stemName, format) {
  const job = await getJobRecord(jobId);
  if (job.userId !== userId) {
    throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
  }
  if (!STEM_NAMES.includes(stemName)) {
    throw createHttpError(400, 'Nama stem tidak valid');
  }
  if (job.status !== 'COMPLETED' || !Array.isArray(job.stems) || job.stems.length === 0) {
    throw createHttpError(400, 'Stem hasil pemisahan belum tersedia untuk diunduh');
  }

  const stem = job.stems.find((s) => s.name === stemName);
  if (!stem) {
    throw createHttpError(404, 'Stem tidak ditemukan pada pekerjaan ini');
  }

  const spec = resolveExportSpec(format, job.sourceFormat);
  const [exported] = await transcodeStorageItems(
    [
      {
        name: stem.name,
        sourceStorageKey: stem.storageKey,
        fileName: stem.fileName || `${stem.name}${path.extname(stem.storageKey || '') || '.flac'}`
      }
    ],
    spec
  );

  return {
    filename: `${stem.name}${exported.ext}`,
    mimeType: exported.mime,
    buffer: exported.buffer
  };
}

/** Export an audio file from the caller's Workbench storage prefix. */
export async function exportStorageObject(userId, { storageKey, format = 'auto', sourceTargetFormat, sourceBitrateKbps, fileName }) {
  if (!storageKey || typeof storageKey !== 'string' || storageKey.includes('..') || !storageKey.startsWith(`workbench/${userId}/`)) {
    throw createHttpError(403, 'Akses ditolak: berkas bukan milik Anda');
  }

  const parsedSourceFormat = sourceTargetFormat
    ? { targetFormat: sourceTargetFormat, bitrateKbps: Number(sourceBitrateKbps) || null }
    : null;
  const spec = resolveExportSpec(format, parsedSourceFormat);

  const rawBase = path.basename(fileName || storageKey, path.extname(fileName || storageKey)) || 'audio';
  const safeBase = sanitizeFileName(rawBase) || 'audio';

  const [exported] = await transcodeStorageItems(
    [
      {
        name: safeBase,
        sourceStorageKey: storageKey,
        fileName: path.basename(storageKey)
      }
    ],
    spec
  );

  const downloadName = `${safeBase}${exported.ext}`;
  return {
    filename: downloadName,
    mimeType: exported.mime,
    buffer: exported.buffer
  };
}
