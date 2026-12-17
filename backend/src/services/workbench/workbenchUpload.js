import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { parseBuffer, parseFile } from 'music-metadata';
import { s3Client, s3PublicClient, BUCKET_NAME, ensureBucketExists } from '../../config/s3.js';
import { parseS3AudioMetadata } from '../../utils/s3AudioMeta.js';
import { createHttpError, sanitizeFileName } from './workbenchValidation.js';
import { assertValidWorkbenchStorageKey } from './workbenchStorage.js';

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

/** Check the local upload's size and format and resolve its source encoding. */
export async function validateUploadedAudio(file) {
  if (!file) {
    throw createHttpError(400, 'Berkas audio wajib diunggah');
  }
  if (file.size > MAX_FILE_SIZE_BYTES || (file.buffer && file.buffer.length > MAX_FILE_SIZE_BYTES)) {
    throw createHttpError(400, 'Ukuran berkas melebihi batas maksimal 100 MB');
  }

  // Use the on-disk size for streamed uploads so validation reflects the file that was actually
  // written.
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

/** Read audio metadata to identify the source container, bit depth, or MP3 bitrate. */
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

/** Choose the upload content type from the file extension. */
function resolveWorkbenchMimeByExt(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'audio/wav';
}

/** Check ownership, size, and audio metadata for a staged S3 upload. */
export async function validateStagedS3Audio(userId, sourceStorageKey, declaredFileName) {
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

  // Use the size reported by storage rather than relying on what the browser declared.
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

/** Issue a signed URL for uploading an audio source to Workbench staging. */
export async function initUpload(userId, { fileName, name, size, fileSize, contentType, mimeType }) {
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
