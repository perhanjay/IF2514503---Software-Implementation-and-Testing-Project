import { GetObjectCommand } from '@aws-sdk/client-s3';
import { parseBuffer, parseStream } from 'music-metadata';
import { s3Client, BUCKET_NAME } from '../config/s3.js';

export const HEADER_INSPECTION_BYTES = 512 * 1024;
export const ALLOWED_AUDIO_CONTAINERS = new Set(['WAVE', 'FLAC', 'MPEG', 'AIFF']);

const WAVE_SUBFORMAT_CODECS = new Map([
  ['0100000000001000800000aa00389b71', 'PCM'],
  ['0300000000001000800000aa00389b71', 'IEEE_FLOAT']
]);

/** Build the validation error for audio that cannot be read. */
function createBadAudioError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** Use an S3 response body to read the source audio metadata. */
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
    // Read metadata from the stream when possible to avoid buffering an entire stem.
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

/** Read enough of the object's header to identify its audio format. */
export async function readS3AudioHeaderFormat(storageKey) {
  const { Body } = await s3Client.send(new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: storageKey,
    Range: `bytes=0-${HEADER_INSPECTION_BYTES - 1}`
  }));
  const header = Buffer.from(await Body.transformToByteArray());
  const { format } = await parseBuffer(header);
  if (format.container !== 'WAVE' || format.codec !== 'non-PCM (65534)') return format;

  // music-metadata reports the outer WAVE_FORMAT_EXTENSIBLE tag. The fmt chunk holds the actual codec GUID.
  for (let offset = 12; offset + 8 <= header.length;) {
    const chunkSize = header.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (header.toString('ascii', offset, offset + 4) === 'fmt ') {
      if (chunkSize < 40 || dataStart + 40 > header.length) break;
      const guid = header.toString('hex', dataStart + 24, dataStart + 40);
      return { ...format, codec: WAVE_SUBFORMAT_CODECS.get(guid) ?? format.codec };
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return format;
}

/** Read and validate the duration and container of the stored audio. */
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
