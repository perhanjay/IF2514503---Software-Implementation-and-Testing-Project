import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PutObjectCommand, GetObjectCommand, CopyObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { parseBuffer, parseFile } from 'music-metadata';
import prisma from '../config/prisma.js';
import redis, { isRedisReady } from '../config/redis.js';
import { s3Client, s3PublicClient, BUCKET_NAME, ensureBucketExists } from '../config/s3.js';
import { TOKEN_PRICING } from '../config/pricing.js';
import { WalletService } from './walletService.js';
import { cleanupUploadedFiles } from '../middlewares/upload.js';
import { runPythonWorker } from './pythonWorkerClient.js';
import { createStreamingZip, collectZipBuffer, s3BodyToArchiveSource } from '../utils/zipStream.js';
import { parseS3AudioMetadata } from '../utils/s3AudioMeta.js';

const WORKBENCH_JOB_TTL_SEC = 86400;
const PRESIGNED_URL_TTL_SEC = 7200;
const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;
const ALLOWED_EXT_REGEX = /\.(wav|flac|mp3)$/i;
const ALLOWED_MIME_TYPES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/flac',
  'audio/x-flac',
  'audio/mpeg',
  'audio/mp3',
  'application/octet-stream'
]);
const STEM_NAMES = ['vocals', 'drums', 'bass', 'other'];
const STEM_INSTRUMENT_LABELS = {
  vocals: 'Vocals: Lead',
  drums: 'Drums: Overhead',
  bass: 'Bass',
  other: 'Other'
};
const MAX_SYNC_DURATION_DRIFT_SEC = 0.1;

// In-process FIFO queue serializing heavy Demucs separation processes (concurrency = 1)
let separationQueueTail = Promise.resolve();
const activeSeparationJobs = new Map();

export function enqueueSeparationTask(taskFn) {
  const run = separationQueueTail.then(() => taskFn());
  separationQueueTail = run.catch(() => {});
  return run;
}

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function autoRefundWorkbenchTokens(userId, amount, description, referenceId) {
  try {
    const existingRefund = await prisma.tokenTransaction.findFirst({
      where: {
        userId,
        referenceId,
        type: 'REFUND'
      }
    });
    if (existingRefund) return existingRefund;
    return await WalletService.creditToken(userId, amount, 'REFUND', description, referenceId);
  } catch (refundErr) {
    console.error('[Workbench Auto-Refund Failed]', refundErr);
    return null;
  }
}

export function isValidUuid(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function sanitizeFileName(name) {
  return String(name || 'audio.wav').replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function ensureRedisConnected() {
  const ready = await isRedisReady();
  if (!ready) {
    throw createHttpError(503, 'Layanan antrean Redis tidak tersedia');
  }
}

async function readJobRecord(jobId) {
  const activeJob = activeSeparationJobs.get(jobId);
  const raw = await redis.get(`workbench:job:${jobId}`);
  // Worker progress can recreate a missing Redis record without the job metadata.
  return raw ? { ...activeJob, ...JSON.parse(raw) } : activeJob;
}

async function getJobRecord(jobId) {
  if (!isValidUuid(jobId)) {
    throw createHttpError(404, 'Pekerjaan workbench tidak ditemukan');
  }
  await ensureRedisConnected();
  const job = await readJobRecord(jobId);
  if (!job) {
    throw createHttpError(404, 'Pekerjaan workbench tidak ditemukan');
  }
  return job;
}

async function saveJobRecord(job) {
  await ensureRedisConnected();
  await redis.set(`workbench:job:${job.jobId}`, JSON.stringify(job), 'EX', WORKBENCH_JOB_TTL_SEC);
}

async function mergeJobUpdate(jobId, patch) {
  await ensureRedisConnected();
  const job = await readJobRecord(jobId);
  const merged = { ...job, ...patch };
  await redis.set(`workbench:job:${jobId}`, JSON.stringify(merged), 'EX', WORKBENCH_JOB_TTL_SEC);
  activeSeparationJobs.set(jobId, merged);
  return merged;
}

async function getSplitRecord(splitId) {
  if (!isValidUuid(splitId)) {
    throw createHttpError(404, 'Manifest pemecahan audio tidak ditemukan');
  }
  await ensureRedisConnected();
  const raw = await redis.get(`workbench:split:${splitId}`);
  if (!raw) {
    throw createHttpError(404, 'Manifest pemecahan audio tidak ditemukan');
  }
  return JSON.parse(raw);
}

async function saveSplitRecord(manifest) {
  await ensureRedisConnected();
  await redis.set(`workbench:split:${manifest.splitId}`, JSON.stringify(manifest), 'EX', WORKBENCH_JOB_TTL_SEC);
}

async function validateUploadedAudio(file) {
  if (!file) {
    throw createHttpError(400, 'Berkas audio wajib diunggah');
  }
  if (file.size > MAX_FILE_SIZE_BYTES || (file.buffer && file.buffer.length > MAX_FILE_SIZE_BYTES)) {
    throw createHttpError(400, 'Ukuran berkas melebihi batas maksimal 100 MB');
  }

  let diskSize = null;
  if (!file.buffer && file.path) {
    const stat = await fs.stat(file.path);
    if (stat.size === 0) {
      throw createHttpError(400, 'Berkas audio kosong (0 byte)');
    }
    if (stat.size > MAX_FILE_SIZE_BYTES) {
      throw createHttpError(400, 'Ukuran berkas melebihi batas maksimal 100 MB');
    }
    diskSize = stat.size;
  } else if (!file.buffer || file.buffer.length === 0) {
    throw createHttpError(400, 'Berkas audio kosong (0 byte)');
  }

  const extOk = ALLOWED_EXT_REGEX.test(file.originalname || '');
  const mime = (file.mimetype || '').toLowerCase();
  const mimeOk = !mime || ALLOWED_MIME_TYPES.has(mime);

  if (!extOk || !mimeOk) {
    throw createHttpError(400, 'Format berkas tidak didukung. Gunakan WAV, FLAC, atau MP3');
  }

  let meta;
  try {
    meta = file.buffer ? await parseBuffer(file.buffer) : await parseFile(file.path);
  } catch {
    throw createHttpError(400, 'Berkas audio rusak atau format tidak didukung');
  }

  if (
    !meta?.format ||
    meta.format.duration === undefined ||
    meta.format.duration === null ||
    Number.isNaN(meta.format.duration) ||
    meta.format.duration <= 0
  ) {
    throw createHttpError(400, 'Berkas audio rusak atau format tidak didukung');
  }

  if (diskSize !== null) {
    file.size = diskSize;
  }

  return detectSourceFormat(file, meta);
}

const REQUESTED_EXPORT_FORMATS = new Set(['auto', 'flac24', 'wav24', 'mp3_320']);
const RESOLVED_FORMAT_META = {
  wav24: { ext: '.wav', mime: 'audio/wav' },
  wav16: { ext: '.wav', mime: 'audio/wav' },
  flac24: { ext: '.flac', mime: 'audio/flac' },
  flac16: { ext: '.flac', mime: 'audio/flac' },
  mp3: { ext: '.mp3', mime: 'audio/mpeg' },
  mp3_320: { ext: '.mp3', mime: 'audio/mpeg' }
};

function detectSourceFormat(file, meta) {
  const ext = path.extname(file?.originalname || '').toLowerCase();
  const codec = (meta?.format?.codec || '').toLowerCase();
  const container = (meta?.format?.container || '').toLowerCase();
  const bitrateKbps = meta?.format?.bitrate ? Math.round(meta.format.bitrate / 1000) : null;
  const bitsPerSample = meta?.format?.bitsPerSample || null;

  if (ext === '.mp3' || container.includes('mpeg') || codec.includes('mp3')) {
    return {
      container: 'mp3',
      targetFormat: 'mp3',
      bitrateKbps: Math.min(320, Math.max(192, bitrateKbps || 320))
    };
  }
  if (ext === '.flac' || container.includes('flac') || codec.includes('flac')) {
    return {
      container: 'flac',
      targetFormat: bitsPerSample === 16 ? 'flac16' : 'flac24',
      bitrateKbps: null
    };
  }
  return {
    container: 'wav',
    targetFormat: bitsPerSample === 16 ? 'wav16' : 'wav24',
    bitrateKbps: null
  };
}

function resolveWorkbenchMimeByExt(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'audio/wav';
}

function assertValidWorkbenchStorageKey(userId, storageKey) {
  if (
    !storageKey ||
    typeof storageKey !== 'string' ||
    storageKey.includes('..') ||
    !storageKey.startsWith(`workbench/${userId}/`)
  ) {
    throw createHttpError(403, 'Akses ditolak: berkas bukan milik Anda');
  }
}

async function cleanupWorkbenchStagingKey(userId, storageKey) {
  if (typeof storageKey === 'string' && storageKey.startsWith(`workbench/${userId}/staging/`)) {
    await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: storageKey })).catch(() => {});
  }
}

async function validateStagedS3Audio(userId, sourceStorageKey, declaredFileName) {
  assertValidWorkbenchStorageKey(userId, sourceStorageKey);

  const resolvedFileName = path.basename(String(declaredFileName || sourceStorageKey || 'audio.wav')).trim();
  if (!ALLOWED_EXT_REGEX.test(resolvedFileName)) {
    throw createHttpError(400, 'Format berkas tidak didukung. Gunakan WAV, FLAC, atau MP3');
  }

  let headRes;
  try {
    headRes = await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: sourceStorageKey }));
  } catch (err) {
    if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      throw createHttpError(400, 'Berkas audio belum selesai diunggah ke object storage');
    }
    throw err;
  }

  const actualSize = Number(headRes?.ContentLength ?? 0);
  if (!Number.isFinite(actualSize) || actualSize <= 0) {
    throw createHttpError(400, 'Berkas audio kosong (0 byte)');
  }
  if (actualSize > MAX_FILE_SIZE_BYTES) {
    throw createHttpError(400, 'Ukuran berkas melebihi batas maksimal 100 MB');
  }

  let meta;
  try {
    meta = await parseS3AudioMetadata(sourceStorageKey, actualSize, new Set(['WAVE', 'FLAC', 'MPEG']));
  } catch (err) {
    if (err?.statusCode === 400) throw err;
    throw createHttpError(400, 'Berkas audio rusak atau format tidak didukung');
  }

  if (
    !meta?.format ||
    meta.format.duration === undefined ||
    meta.format.duration === null ||
    Number.isNaN(meta.format.duration) ||
    meta.format.duration <= 0
  ) {
    throw createHttpError(400, 'Berkas audio rusak atau format tidak didukung');
  }

  return {
    fileName: resolvedFileName,
    sourceFormat: detectSourceFormat({ originalname: resolvedFileName }, meta)
  };
}

function resolveExportSpec(requestedFormat = 'auto', sourceFormat = null) {
  const normalized = String(requestedFormat || 'auto').trim().toLowerCase();
  if (!REQUESTED_EXPORT_FORMATS.has(normalized)) {
    throw createHttpError(400, 'Format unduhan tidak didukung. Pilih auto, flac24, wav24, atau mp3_320');
  }

  let targetFormat = normalized;
  let bitrateKbps = normalized === 'mp3_320' ? 320 : null;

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

function itemsAlreadyMatchTargetFormat(items, spec) {
  if (spec.targetFormat !== 'flac24' && spec.targetFormat !== 'wav24') {
    return false;
  }
  return items.length > 0 && items.every((item) => String(item.sourceStorageKey || '').toLowerCase().endsWith(spec.ext));
}

async function runExportWorker(items) {
  const result = await runPythonWorker({ items }, '--export-stdin', 180000);
  const output = result?.items;
  if (!Array.isArray(output) || output.length === 0) {
    throw createHttpError(502, 'Worker tidak mengembalikan hasil ekspor audio');
  }
  return output;
}

async function buildStreamingOrBufferedAudioZip(items, spec, rawSourceName, suffix, { stream = false } = {}) {
  const baseName = path.basename(rawSourceName || 'Workbench', path.extname(rawSourceName || ''));
  const safeTitle = sanitizeFileName(baseName) || 'Workbench';
  const filename = `Polaris_Workbench_${safeTitle}_${suffix}.zip`;

  let entries;
  let onCleanup = null;

  if (itemsAlreadyMatchTargetFormat(items, spec)) {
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
        : { name: `${item.name}${spec.ext}`, loadSource: () => fetchItemSource(item) }
    );
  } else {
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

async function signStorageUrl(storageKey) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: storageKey
  });
  return getSignedUrl(s3PublicClient, command, { expiresIn: PRESIGNED_URL_TTL_SEC });
}

async function attachStemUrls(stems = []) {
  return Promise.all(
    stems.map(async (stem) => {
      const audioUrl = await signStorageUrl(stem.storageKey);
      const previewAudioUrl = stem.previewStorageKey
        ? await signStorageUrl(stem.previewStorageKey)
        : audioUrl;
      const originalAudioUrl =
        stem.isTrimmed && stem.originalStorageKey
          ? await signStorageUrl(stem.originalStorageKey)
          : audioUrl;
      return {
        name: stem.name,
        label: stem.label,
        storageKey: stem.storageKey,
        previewStorageKey: stem.previewStorageKey || null,
        audioUrl,
        previewAudioUrl,
        originalAudioUrl,
        durationSec: stem.durationSec,
        originalDurationSec: stem.originalDurationSec ?? stem.durationSec,
        isTrimmed: Boolean(stem.isTrimmed)
      };
    })
  );
}

function isNumericInput(val) {
  return typeof val === 'number' || (typeof val === 'string' && val.trim() !== '');
}

function parseSplitRegions(regionsInput) {
  let parsed = regionsInput;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw createHttpError(400, 'Format JSON daftar region tidak valid');
    }
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 100) {
    throw createHttpError(400, 'Daftar region harus berupa array berisi 1 hingga 100 segmen');
  }

  return parsed.map((region, idx) => {
    if (!region || typeof region !== 'object' || Array.isArray(region)) {
      throw createHttpError(400, `Region ke-${idx + 1} tidak valid`);
    }
    const rawStart = region.startSec;
    const rawEnd = region.endSec;
    if (!isNumericInput(rawStart) || !isNumericInput(rawEnd)) {
      throw createHttpError(400, `Batas waktu region ke-${idx + 1} wajib berupa angka`);
    }
    const startSec = Number(rawStart);
    const endSec = Number(rawEnd);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
      throw createHttpError(400, `Rentang waktu region ke-${idx + 1} tidak valid`);
    }
    if (endSec - startSec < 0.01 - 1e-9) {
      throw createHttpError(400, `Durasi region ke-${idx + 1} minimal 0.01 detik`);
    }
    return {
      name: typeof region.name === 'string' ? region.name : '',
      startSec,
      endSec
    };
  });
}

function parseSplitFadeMs(fadeMsInput) {
  if (fadeMsInput === undefined || fadeMsInput === null || fadeMsInput === '') {
    return 15;
  }
  if (!isNumericInput(fadeMsInput)) {
    throw createHttpError(400, 'Parameter fadeMs harus berupa angka antara 0 hingga 100');
  }
  const num = Number(fadeMsInput);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw createHttpError(400, 'Parameter fadeMs harus berupa angka antara 0 hingga 100');
  }
  return num;
}

export class WorkbenchService {
  static async initUpload(userId, { fileName, name, size, fileSize, contentType, mimeType } = {}) {
    const resolvedName = typeof (fileName || name) === 'string' ? (fileName || name).trim() : '';
    if (!resolvedName || !ALLOWED_EXT_REGEX.test(resolvedName)) {
      throw createHttpError(400, 'Format berkas tidak didukung. Gunakan WAV, FLAC, atau MP3');
    }

    const rawMime = contentType ?? mimeType;
    const declaredType = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : '';
    if (declaredType && !ALLOWED_MIME_TYPES.has(declaredType) && !declaredType.startsWith('audio/')) {
      throw createHttpError(400, 'Format berkas tidak didukung. Gunakan WAV, FLAC, atau MP3');
    }

    const declaredSize = Number(size ?? fileSize);
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      throw createHttpError(400, 'Ukuran berkas audio tidak valid');
    }
    if (declaredSize > MAX_FILE_SIZE_BYTES) {
      throw createHttpError(400, 'Ukuran berkas melebihi batas maksimal 100 MB');
    }

    await ensureBucketExists();

    const uploadId = crypto.randomUUID();
    const safeName = sanitizeFileName(resolvedName);
    const storageKey = `workbench/${userId}/staging/${uploadId}-${safeName}`;
    const resolvedContentType = declaredType || resolveWorkbenchMimeByExt(resolvedName);

    const command = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: storageKey,
      ContentType: resolvedContentType
    });
    const uploadUrl = await getSignedUrl(s3PublicClient, command, { expiresIn: 3600 });

    return {
      uploadId,
      storageKey,
      uploadUrl,
      contentType: resolvedContentType
    };
  }

  static async startSeparation(userId, file, body = {}) {
    try {
      let sourceFormat;
      let originalFileName;
      let sourceStorageKey;
      let jobId;
      const separationCost = TOKEN_PRICING.STEM_SEPARATION;

      if (!file && body?.sourceStorageKey) {
        const validated = await validateStagedS3Audio(userId, body.sourceStorageKey, body.fileName || body.name);
        sourceFormat = validated.sourceFormat;
        originalFileName = validated.fileName;
        sourceStorageKey = body.sourceStorageKey;
        await WalletService.ensureSufficientBalance(userId, separationCost, 'pemisahan stem AI');
        jobId = crypto.randomUUID();
      } else {
        sourceFormat = await validateUploadedAudio(file);
        await WalletService.ensureSufficientBalance(userId, separationCost, 'pemisahan stem AI');
        await ensureBucketExists();

        jobId = crypto.randomUUID();
        originalFileName = file.originalname;
        const safeName = sanitizeFileName(originalFileName);
        sourceStorageKey = `workbench/${userId}/${jobId}/source/${safeName}`;

        await s3Client.send(
          new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: sourceStorageKey,
            Body: file.buffer || fsSync.createReadStream(file.path),
            ContentLength: file.buffer ? file.buffer.length : Number(file.size),
            ContentType: file.mimetype || 'audio/wav'
          })
        );
        await cleanupUploadedFiles(file);
      }

    const initialJob = {
      jobId,
      userId,
      fileName: originalFileName,
      sourceStorageKey,
      sourceFormat,
      status: 'QUEUED',
      progress: 0,
      stepMessage: 'Menunggu antrean pemrosesan',
      stems: [],
      tokenCost: separationCost,
      tokenRefunded: false,
      error: null,
      createdAt: new Date().toISOString()
    };

    await saveJobRecord(initialJob);

    let debitResult;
    try {
      debitResult = await WalletService.debitWithBalanceCheck(
        userId,
        separationCost,
        'DEDUCTION',
        `AI Stem Separator: ${originalFileName}`,
        jobId,
        'pemisahan stem AI'
      );
    } catch (err) {
      await redis.del(`workbench:job:${jobId}`).catch(() => {});
      throw err;
    }

    activeSeparationJobs.set(jobId, initialJob);
    enqueueSeparationTask(async () => {
      const redisKey = `workbench:job:${jobId}`;
      try {
        await mergeJobUpdate(jobId, {
          status: 'PROCESSING',
          progress: 5,
          stepMessage: 'Memulai pemisahan stem'
        });

        const result = await runPythonWorker(
          {
            jobId,
            userId,
            fileName: originalFileName,
            sourceStorageKey,
            redisKey
          },
          '--separate-stdin',
          600000
        );

        const stems = (result.stems || []).map((stem) => ({
          name: stem.name,
          label: stem.label,
          storageKey: stem.storageKey,
          originalStorageKey: stem.storageKey,
          previewStorageKey: stem.previewStorageKey || null,
          durationSec: stem.durationSec,
          originalDurationSec: stem.durationSec,
          isTrimmed: false
        }));

        await mergeJobUpdate(jobId, {
          status: 'COMPLETED',
          progress: 100,
          stepMessage: 'Pemisahan stem selesai',
          durationSec: result.durationSec,
          stems,
          error: null
        });
      } catch (err) {
        const refundRes = await autoRefundWorkbenchTokens(
          userId,
          separationCost,
          `[Auto-Refund] Kegagalan AI Stem Separator: ${originalFileName}`,
          jobId
        );
        await mergeJobUpdate(jobId, {
          status: 'FAILED',
          stepMessage: 'Pemisahan stem gagal',
          error: err.message || 'Gagal memisahkan stem audio',
          tokenRefunded: Boolean(refundRes)
        }).catch(() => {});
      } finally {
        activeSeparationJobs.delete(jobId);
        await cleanupWorkbenchStagingKey(userId, sourceStorageKey);
      }
    }).catch(() => {});

    return {
      jobId,
      status: 'QUEUED',
      fileName: originalFileName,
      tokensCharged: separationCost,
      walletBalance: debitResult.wallet.balance
    };
    } catch (err) {
      await cleanupUploadedFiles(file);
      throw err;
    }
  }

  static async getJobStatus(jobId, userId) {
    const job = await getJobRecord(jobId);
    if (job.userId !== userId) {
      throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
    }

    const stems = await attachStemUrls(job.stems || []);
    return {
      jobId: job.jobId,
      fileName: job.fileName,
      sourceFormat: job.sourceFormat || null,
      status: job.status,
      progress: job.progress ?? 0,
      stepMessage: job.stepMessage || '',
      stems,
      tokenCost: job.tokenCost ?? TOKEN_PRICING.STEM_SEPARATION,
      tokenRefunded: Boolean(job.tokenRefunded),
      error: job.error || null
    };
  }

  static async splitAudio({
    userId,
    file,
    sourceStorageKey: stagedStorageKey,
    fileName: declaredFileName,
    jobId,
    stemName,
    regions,
    fadeMs
  }) {
    const normalizedRegions = parseSplitRegions(regions);
    const parsedFadeMs = parseSplitFadeMs(fadeMs);
    const splitCost = TOKEN_PRICING.ASSET_SPLIT;

    let splitId;
    let sourceStorageKey;
    let sourceFileName;
    let sourceFormat = null;

    if (file) {
      try {
        sourceFormat = await validateUploadedAudio(file);
        await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');
        await ensureBucketExists();

        splitId = crypto.randomUUID();
        const safeName = sanitizeFileName(file.originalname);
        sourceStorageKey = `workbench/${userId}/split-${splitId}/source_${safeName}`;
        sourceFileName = file.originalname;

        await s3Client.send(
          new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: sourceStorageKey,
            Body: file.buffer || fsSync.createReadStream(file.path),
            ContentLength: file.buffer ? file.buffer.length : Number(file.size),
            ContentType: file.mimetype || 'audio/wav'
          })
        );
      } finally {
        await cleanupUploadedFiles(file);
      }
    } else if (stagedStorageKey) {
      const validated = await validateStagedS3Audio(userId, stagedStorageKey, declaredFileName);
      await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');
      splitId = crypto.randomUUID();
      sourceStorageKey = stagedStorageKey;
      sourceFileName = validated.fileName;
      sourceFormat = validated.sourceFormat;
    } else if (jobId) {
      const job = await getJobRecord(jobId);
      if (job.userId !== userId) {
        throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
      }
      if (job.status !== 'COMPLETED' || !Array.isArray(job.stems) || job.stems.length === 0) {
        throw createHttpError(400, 'Pemisahan stem belum selesai');
      }
      if (!stemName || !STEM_NAMES.includes(stemName)) {
        throw createHttpError(400, 'Nama stem tidak valid');
      }
      const targetStem = job.stems.find((s) => s.name === stemName);
      if (!targetStem) {
        throw createHttpError(404, 'Stem tidak ditemukan pada pekerjaan ini');
      }

      await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');

      splitId = crypto.randomUUID();
      sourceStorageKey = targetStem.storageKey;
      sourceFormat = job.sourceFormat || null;
      sourceFileName = `${stemName}${path.extname(targetStem.storageKey) || '.flac'}`;
    } else {
      throw createHttpError(400, 'Unggah berkas audio atau sertakan jobId stem');
    }

    const debitResult = await WalletService.debitWithBalanceCheck(
      userId,
      splitCost,
      'DEDUCTION',
      `Asset Splitter (${normalizedRegions.length} region): ${sourceFileName}`,
      splitId,
      'pemecahan aset audio'
    );

    try {
      const result = await runPythonWorker(
        {
          splitId,
          userId,
          sourceStorageKey,
          fileName: sourceFileName,
          regions: normalizedRegions,
          fadeMs: parsedFadeMs
        },
        '--split-stdin',
        180000
      );

      const manifestAssets = (result.assets || []).map((asset) => ({
        name: asset.name,
        fileName: asset.fileName || `${asset.name}.flac`,
        storageKey: asset.storageKey,
        previewStorageKey: asset.previewStorageKey || null,
        durationSec: asset.durationSec
      }));

      await saveSplitRecord({
        splitId,
        userId,
        sourceFileName,
        sourceFormat,
        assets: manifestAssets
      });

      const signedAssets = await Promise.all(
        manifestAssets.map(async (asset) => {
          const audioUrl = await signStorageUrl(asset.storageKey);
          const previewAudioUrl = asset.previewStorageKey
            ? await signStorageUrl(asset.previewStorageKey)
            : audioUrl;
          return {
            ...asset,
            audioUrl,
            previewAudioUrl
          };
        })
      );

      return {
        splitId,
        sourceFileName,
        sourceFormat,
        fadeMs: parsedFadeMs,
        totalAssets: signedAssets.length,
        assets: signedAssets,
        tokensCharged: splitCost,
        walletBalance: debitResult.wallet.balance
      };
    } catch (err) {
      await autoRefundWorkbenchTokens(
        userId,
        splitCost,
        `[Auto-Refund] Kegagalan Asset Splitter: ${sourceFileName}`,
        splitId
      );
      throw err;
    } finally {
      await cleanupWorkbenchStagingKey(userId, stagedStorageKey);
    }
  }

  static async downloadSplitZip(splitId, userId, format = 'auto', { stream = false } = {}) {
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

  static async downloadJobZip(jobId, userId, format = 'auto', { stream = false } = {}) {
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

  static async downloadJobStem(jobId, userId, stemName, format = 'auto') {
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

  static async exportStorageObject(userId, { storageKey, format = 'auto', sourceTargetFormat, sourceBitrateKbps, fileName }) {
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

  static async sendJobToSession(jobId, userId, { title, stemNames } = {}) {
    const job = await getJobRecord(jobId);
    if (job.userId !== userId) {
      throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
    }
    if (job.status !== 'COMPLETED' || !Array.isArray(job.stems) || job.stems.length === 0) {
      throw createHttpError(400, 'Stem hasil pemisahan belum siap dikirim ke Studio Workspace');
    }

    let requestedNames;
    if (stemNames !== undefined) {
      if (!Array.isArray(stemNames) || stemNames.length === 0) {
        throw createHttpError(400, 'Daftar stemNames harus berupa array non-kosong');
      }
      const uniqueNames = [...new Set(stemNames)];
      if (uniqueNames.some((n) => !STEM_NAMES.includes(n))) {
        throw createHttpError(400, 'Pilihan stemNames mengandung nama stem yang tidak valid');
      }
      requestedNames = uniqueNames;
    } else {
      requestedNames = job.stems.map((s) => s.name);
    }

    const stemMap = new Map(job.stems.map((s) => [s.name, s]));
    const selectedStems = requestedNames.map((name) => stemMap.get(name)).filter(Boolean);
    if (selectedStems.length !== requestedNames.length) {
      throw createHttpError(400, 'Sebagian stem yang dipilih tidak tersedia');
    }

    const durations = selectedStems.map((s) => Number(s.durationSec || 0));
    const minDur = Math.min(...durations);
    const maxDur = Math.max(...durations);
    if (maxDur - minDur > MAX_SYNC_DURATION_DRIFT_SEC) {
      throw createHttpError(
        400,
        'Durasi antar stem tidak sinkron (selisih melebihi 0.1 detik).'
      );
    }

    const sessionId = crypto.randomUUID();
    const copiedTracks = await Promise.all(
      selectedStems.map(async (stem) => {
        const trackId = crypto.randomUUID();
        const ext = path.extname(stem.storageKey || '') || '.flac';
        const destKey = `sessions/${sessionId}/raw/${stem.name}${ext}`;
        await s3Client.send(
          new CopyObjectCommand({
            Bucket: BUCKET_NAME,
            CopySource: `${BUCKET_NAME}/${stem.storageKey}`,
            Key: destKey
          })
        );

        let rawPreviewKey = null;
        if (stem.previewStorageKey) {
          const previewDestKey = `sessions/${sessionId}/preview/raw_${trackId}.mp3`;
          try {
            await s3Client.send(
              new CopyObjectCommand({
                Bucket: BUCKET_NAME,
                CopySource: `${BUCKET_NAME}/${stem.previewStorageKey}`,
                Key: previewDestKey
              })
            );
            rawPreviewKey = previewDestKey;
          } catch {
            rawPreviewKey = null;
          }
        }

        const label = STEM_INSTRUMENT_LABELS[stem.name] || 'Other';
        return {
          id: trackId,
          fileName: `${stem.name}${ext}`,
          originalStorageKey: destKey,
          rawPreviewKey,
          instrumentLabel: label,
          detectedLabel: label,
          isStereo: true,
          durationSec: stem.durationSec ?? null,
          status: 'PENDING'
        };
      })
    );

    const defaultTitle = job.fileName
      ? `${path.basename(job.fileName, path.extname(job.fileName))} (Workbench)`
      : `Workbench Session ${new Date().toLocaleDateString()}`;
    const sessionTitle = typeof title === 'string' && title.trim() ? title.trim() : defaultTitle;

    const session = await prisma.$transaction(async (tx) =>
      tx.session.create({
        data: {
          id: sessionId,
          userId,
          title: sessionTitle,
          status: 'READY',
          sampleRate: 48000,
          bitDepth: 24,
          estimatedTokens: TOKEN_PRICING.SESSION_REPAIR,
          tracks: {
            create: copiedTracks
          }
        },
        include: {
          tracks: true
        }
      })
    );

    return {
      session,
      message: 'Stem workbench berhasil dikirim ke Studio Workspace'
    };
  }
}
