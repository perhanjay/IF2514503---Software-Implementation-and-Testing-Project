import { GetObjectCommand } from '@aws-sdk/client-s3';
import { parseBuffer, parseStream } from 'music-metadata';
import { s3Client, BUCKET_NAME } from '../config/s3.js';

export const HEADER_INSPECTION_BYTES = 512 * 1024;
export const ALLOWED_AUDIO_CONTAINERS = new Set(['WAVE', 'FLAC', 'MPEG', 'AIFF']);

function createBadAudioError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

export async function readMetadataFromS3Command(params, knownSize) {
  const s3Res = await s3Client.send(new GetObjectCommand(params));
  const body = s3Res?.Body;
  if (!body) {
    throw createBadAudioError('Objek audio tidak memiliki konten yang dapat dibaca');
  }
  if (typeof body.on === 'function') {
    body.on('error', () => {});
  }
  try {
    if (typeof body.pipe === 'function') {
      return await parseStream(body, { size: knownSize });
    }
    if (typeof body.transformToByteArray === 'function') {
      const bytes = await body.transformToByteArray();
      return await parseBuffer(Buffer.from(bytes), { size: knownSize });
    }
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      return await parseBuffer(Buffer.from(body), { size: knownSize });
    }
    throw createBadAudioError('Stream objek audio tidak valid');
  } finally {
    if (typeof body.destroy === 'function') {
      body.destroy();
    }
  }
}

export async function parseS3AudioMetadata(storageKey, knownSize, allowedContainers = ALLOWED_AUDIO_CONTAINERS) {
  if (knownSize > HEADER_INSPECTION_BYTES) {
    try {
      const boundedMeta = await readMetadataFromS3Command({
        Bucket: BUCKET_NAME,
        Key: storageKey,
        Range: `bytes=0-${HEADER_INSPECTION_BYTES - 1}`
      }, knownSize);
      const boundedDuration = boundedMeta?.format?.duration;
      if (
        allowedContainers.has(boundedMeta?.format?.container) &&
        Number.isFinite(boundedDuration) &&
        boundedDuration > 0
      ) {
        return boundedMeta;
      }
    } catch {
      // Fallback to full object inspection when bounded header range lacks duration metadata
    }
  }

  return await readMetadataFromS3Command({
    Bucket: BUCKET_NAME,
    Key: storageKey
  }, knownSize);
}
