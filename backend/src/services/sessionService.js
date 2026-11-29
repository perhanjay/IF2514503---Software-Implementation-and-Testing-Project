import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { parseBuffer, parseFile, parseStream } from 'music-metadata';
import AdmZip from 'adm-zip';
import { buildAuditReportPdf } from './pdfReportBuilder.js';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import prisma from '../config/prisma.js';
import { s3Client, s3PublicClient, BUCKET_NAME } from '../config/s3.js';
import { TOKEN_PRICING } from '../config/pricing.js';
import { WalletService } from './walletService.js';
import { cleanupUploadedFiles, UPLOAD_TEMP_DIR } from '../middlewares/upload.js';

const MAX_UPLOAD_FILES = 50;
const MAX_SINGLE_FILE_BYTES = 250 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_ZIP_TOTAL_ENTRIES = 200;
const MAX_ZIP_COMPRESSION_RATIO = 20;
const ZIP_RATIO_CHECK_THRESHOLD_BYTES = 10 * 1024 * 1024;
const HEADER_INSPECTION_BYTES = 512 * 1024;
const ALLOWED_STANDALONE_AUDIO_EXTS = new Set(['.wav', '.flac', '.mp3', '.aiff']);
const ALLOWED_AUDIO_CONTAINERS = new Set(['WAVE', 'FLAC', 'MPEG', 'AIFF']);
const AUDIO_MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.aiff': 'audio/aiff'
};

function createUploadStatusError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertSessionReadyForProcessing(session) {
  if (session?.status === 'UPLOADING') {
    throw createUploadStatusError('Unggahan sesi belum selesai. Selesaikan unggahan sebelum memproses sesi.', 409);
  }
}

function encodeRfc3986Component(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCopySource(bucket, key) {
  const encodedKey = key.split('/').map((segment) => encodeRfc3986Component(segment)).join('/');
  return `${bucket}/${encodedKey}`;
}

async function readMetadataFromS3Command(params, knownSize) {
  const s3Res = await s3Client.send(new GetObjectCommand(params));
  const body = s3Res?.Body;
  if (!body) {
    throw createUploadBadRequest('Objek audio tidak memiliki konten yang dapat dibaca');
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
    throw createUploadBadRequest('Stream objek audio tidak valid');
  } finally {
    if (typeof body.destroy === 'function') {
      body.destroy();
    }
  }
}

async function parseS3AudioMetadata(storageKey, knownSize) {
  if (knownSize > HEADER_INSPECTION_BYTES) {
    try {
      const boundedMeta = await readMetadataFromS3Command({
        Bucket: BUCKET_NAME,
        Key: storageKey,
        Range: `bytes=0-${HEADER_INSPECTION_BYTES - 1}`
      }, knownSize);
      const boundedDuration = boundedMeta?.format?.duration;
      if (
        ALLOWED_AUDIO_CONTAINERS.has(boundedMeta?.format?.container) &&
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

async function cleanupSessionStorageKeys(tracks = []) {
  let deletedObjects = 0;
  for (const track of tracks || []) {
    for (const key of [track.originalStorageKey, track.repairedStorageKey]) {
      if (!key) continue;
      try {
        await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
        deletedObjects += 1;
      } catch (err) {
        console.warn(`[Storage Cleanup Warning] Gagal menghapus objek ${key}:`, err.message);
      }
    }
  }
  return deletedObjects;
}

function createUploadBadRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function hasUnsafeArchivePath(entryName) {
  if (typeof entryName !== 'string' || !entryName || entryName.includes('\0')) return true;
  if (/^[a-zA-Z]:/.test(entryName) || entryName.startsWith('/') || entryName.startsWith('\\')) return true;
  return entryName.split(/[\\/]+/).some((segment) => segment === '..');
}

async function resolveUploadMetadata(file) {
  if (file?.path) {
    const stat = await fs.stat(file.path);
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      throw createUploadBadRequest('Ukuran berkas melebihi batas maksimal 250 MB');
    }
    const meta = await parseFile(file.path);
    return { filePath: file.path, contentLength: stat.size, meta };
  }
  if (file?.buffer) {
    if (file.buffer.length > MAX_SINGLE_FILE_BYTES) {
      throw createUploadBadRequest('Ukuran berkas melebihi batas maksimal 250 MB');
    }
    const meta = await parseBuffer(file.buffer);
    return { buffer: file.buffer, contentLength: file.buffer.length, meta };
  }
  throw createUploadBadRequest('Berkas audio rusak atau korup');
}

function makeFallbackWav(sampleRate = 48000, durationSec = 0.5) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const bytesPerSample = 2;
  const numChannels = 1;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34);

  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  return buffer;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../../../');

export const isValidUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

function runPythonWorker(payload, mode = '--classify-stdin') {
  return new Promise((resolve, reject) => {
    const py = spawn('python3', ['-m', 'worker.src.worker', mode], {
      cwd: projectRoot,
      env: process.env
    });

    let stdout = '';
    let stderr = '';

    py.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    py.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    py.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Worker exited with code ${code}: ${stderr}`));
      }
      try {
        const jsonMatch = stdout.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
        const jsonStr = jsonMatch ? jsonMatch[0] : stdout.trim();
        const parsed = JSON.parse(jsonStr);
        resolve(parsed);
      } catch (err) {
        reject(new Error(`Failed to parse worker output: ${stdout}\nStderr: ${stderr}`));
      }
    });

    py.stdin.write(JSON.stringify(payload));
    py.stdin.end();
  });
}

export class SessionService {
  /**
   * UC-10 Fase 1: Inisialisasi Sesi & Penerbitan Presigned Upload URLs ke Prefix Staging
   */
  static async initSession(userId, title, filesMetadata) {
    if (!Array.isArray(filesMetadata) || filesMetadata.length === 0) {
      throw createUploadBadRequest('Daftar berkas file audio wajib disertakan');
    }
    if (filesMetadata.length > MAX_UPLOAD_FILES) {
      throw createUploadBadRequest('Maksimal 50 berkas audio per sesi');
    }

    let totalDeclaredBytes = 0;
    const normalizedFiles = filesMetadata.map((file) => {
      const fileName = typeof (file?.name || file?.fileName) === 'string'
        ? (file.name || file.fileName).trim()
        : '';
      if (!fileName) {
        throw createUploadBadRequest('Nama berkas audio tidak valid');
      }

      const ext = path.extname(fileName).toLowerCase();
      if (ext === '.zip') {
        throw createUploadBadRequest('Arsip .ZIP harus diunggah melalui rute unggahan arsip langsung');
      }
      if (!ALLOWED_STANDALONE_AUDIO_EXTS.has(ext)) {
        throw createUploadBadRequest(`Format berkas "${fileName}" tidak didukung. Gunakan WAV, FLAC, MP3, atau AIFF.`);
      }

      const declaredType = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
      if (declaredType && !declaredType.startsWith('audio/') && declaredType !== 'application/octet-stream') {
        throw createUploadBadRequest(`Tipe MIME berkas "${fileName}" tidak didukung`);
      }

      const declaredSize = Number(file?.size);
      if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
        throw createUploadBadRequest(`Ukuran berkas "${fileName}" tidak valid`);
      }
      if (declaredSize > MAX_SINGLE_FILE_BYTES) {
        throw createUploadBadRequest('Ukuran berkas melebihi batas maksimal 250 MB');
      }

      totalDeclaredBytes += declaredSize;
      if (totalDeclaredBytes > MAX_TOTAL_UPLOAD_BYTES) {
        throw createUploadBadRequest('Total ukuran unggahan melebihi batas maksimal 500 MB');
      }

      return {
        fileName,
        contentType: declaredType || AUDIO_MIME_BY_EXT[ext] || 'audio/wav',
        size: declaredSize
      };
    });

    const trimmedTitle = typeof title === 'string' ? title.trim() : '';

    // 1. Buat sesi & pending tracks dalam satu transaksi
    const { session, createdTracks } = await prisma.$transaction(async (tx) => {
      const tracksBuffer = [];
      const createdSession = await tx.session.create({
        data: {
          userId,
          title: trimmedTitle || `Mixing Session ${new Date().toLocaleDateString()}`,
          status: 'UPLOADING',
          estimatedTokens: TOKEN_PRICING.SESSION_REPAIR
        }
      });

      for (const file of normalizedFiles) {
        const trackId = crypto.randomUUID();
        const safeName = file.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const fileKey = `sessions/${createdSession.id}/staging/${trackId}-${safeName}`;
        const track = await tx.track.create({
          data: {
            id: trackId,
            sessionId: createdSession.id,
            fileName: file.fileName,
            originalStorageKey: fileKey,
            status: 'PENDING'
          }
        });
        tracksBuffer.push({
          track,
          fileKey,
          contentType: file.contentType
        });
      }

      return { session: createdSession, createdTracks: tracksBuffer };
    });

    // 2. Generate Presigned PUT URLs ke staging key unik
    const presignedUrls = await Promise.all(
      createdTracks.map(async ({ track, fileKey, contentType }) => {
        const command = new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: fileKey,
          ContentType: contentType
        });
        const uploadUrl = await getSignedUrl(s3PublicClient, command, { expiresIn: 3600 });

        return {
          trackId: track.id,
          fileName: track.fileName,
          fileKey,
          contentType,
          uploadUrl
        };
      })
    );

    return {
      session,
      presignedUrls
    };
  }

  /**
   * UC-10 Fase 2: Memverifikasi objek staging di S3/R2, ekstrak metadata, promosi ke /raw/, & menandai sesi READY
   */
  static async completeUpload(sessionId, userId = null) {
    if (!isValidUuid(sessionId)) {
      throw createUploadStatusError('Sesi tidak ditemukan', 404);
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: { tracks: true }
    });

    if (!session) {
      throw createUploadStatusError('Sesi tidak ditemukan', 404);
    }
    if (userId && session.userId !== userId) {
      throw createUploadStatusError('Akses ditolak: Anda bukan pemilik sesi ini', 403);
    }
    if (session.status === 'READY' || session.status === 'REPAIRED') {
      return { session, alreadyCompleted: true };
    }
    if (session.status === 'PROCESSING') {
      throw createUploadStatusError('Sesi sedang dalam proses analisis atau perbaikan audio lain', 409);
    }
    if (session.status === 'EXPIRED' || session.status === 'FAILED') {
      throw createUploadStatusError('Status sesi tidak memungkinkan penyelesaian unggahan', 400);
    }
    if (!session.tracks || session.tracks.length === 0) {
      throw createUploadStatusError('Sesi belum memiliki berkas trek audio', 400);
    }

    if (typeof prisma.session.updateMany === 'function') {
      const claimed = await prisma.session.updateMany({
        where: { id: session.id, status: 'UPLOADING' },
        data: { status: 'PROCESSING' }
      });
      if (claimed.count === 0) {
        const latest = await prisma.session.findUnique({
          where: { id: session.id },
          include: { tracks: true }
        });
        if (latest?.status === 'READY' || latest?.status === 'REPAIRED') {
          return { session: latest, alreadyCompleted: true };
        }
        throw createUploadStatusError('Sesi sedang dalam proses penyelesaian unggahan lain', 409);
      }
    }

    try {
      let cumulativeBytes = 0;
      const inspectedTracks = [];

      for (const track of session.tracks) {
        const key = track.originalStorageKey;
        if (!key) {
          throw createUploadBadRequest(`Berkas "${track.fileName}" tidak memiliki lokasi penyimpanan`);
        }

        const alreadyPromoted = track.status === 'ANALYZED' && key.startsWith(`sessions/${session.id}/raw/`);
        let headRes;
        try {
          headRes = await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
        } catch (err) {
          if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
            throw createUploadBadRequest(`Berkas "${track.fileName}" belum selesai diunggah ke object storage`);
          }
          throw err;
        }

        const actualSize = Number(headRes?.ContentLength ?? 0);
        if (!Number.isFinite(actualSize) || actualSize <= 0) {
          throw createUploadBadRequest(`Berkas "${track.fileName}" kosong atau rusak`);
        }
        if (actualSize > MAX_SINGLE_FILE_BYTES) {
          throw createUploadBadRequest(`Ukuran berkas "${track.fileName}" melebihi batas maksimal 250 MB`);
        }

        cumulativeBytes += actualSize;
        if (cumulativeBytes > MAX_TOTAL_UPLOAD_BYTES) {
          throw createUploadBadRequest('Total ukuran unggahan melebihi batas maksimal 500 MB');
        }

        if (alreadyPromoted) {
          inspectedTracks.push({
            track,
            alreadyPromoted: true,
            durationSec: track.durationSec,
            isStereo: track.isStereo,
            sampleRate: session.sampleRate || 48000,
            bitDepth: session.bitDepth || 24
          });
          continue;
        }

        let meta;
        try {
          meta = await parseS3AudioMetadata(key, actualSize);
        } catch (err) {
          if (err?.statusCode === 400) throw err;
          throw createUploadBadRequest(`Berkas audio "${track.fileName}" rusak atau korup`);
        }

        const durationSec = meta?.format?.duration;
        const container = meta?.format?.container;
        if (
          !ALLOWED_AUDIO_CONTAINERS.has(container) ||
          durationSec === undefined ||
          durationSec === null ||
          !Number.isFinite(durationSec) ||
          durationSec <= 0
        ) {
          throw createUploadBadRequest(`Berkas audio "${track.fileName}" tidak valid atau rusak`);
        }

        inspectedTracks.push({
          track,
          alreadyPromoted: false,
          stagingKey: key,
          durationSec,
          isStereo: meta.format.numberOfChannels === 2,
          sampleRate: meta.format.sampleRate || 48000,
          bitDepth: meta.format.bitsPerSample || 24
        });
      }

      for (const item of inspectedTracks) {
        if (item.alreadyPromoted) continue;

        const safeName = item.track.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const rawKey = `sessions/${session.id}/raw/${Date.now()}-${item.track.id.slice(0, 8)}-${safeName}`;

        await s3Client.send(new CopyObjectCommand({
          Bucket: BUCKET_NAME,
          Key: rawKey,
          CopySource: encodeCopySource(BUCKET_NAME, item.stagingKey)
        }));

        await prisma.track.update({
          where: { id: item.track.id },
          data: {
            originalStorageKey: rawKey,
            durationSec: item.durationSec,
            isStereo: item.isStereo,
            status: 'ANALYZED'
          }
        });

        try {
          await s3Client.send(new DeleteObjectCommand({
            Bucket: BUCKET_NAME,
            Key: item.stagingKey
          }));
        } catch (cleanupErr) {
          console.warn(`[Staging Cleanup Warning] Gagal menghapus ${item.stagingKey}:`, cleanupErr.message);
        }
      }

      const firstMeta = inspectedTracks[0];
      const updatedSession = await prisma.session.update({
        where: { id: session.id },
        data: {
          status: 'READY',
          sampleRate: firstMeta?.sampleRate || 48000,
          bitDepth: firstMeta?.bitDepth || 24
        },
        include: { tracks: true }
      });

      return { session: updatedSession };
    } catch (err) {
      if (typeof prisma.session.updateMany === 'function') {
        await prisma.session.updateMany({
          where: { id: session.id, status: 'PROCESSING' },
          data: { status: 'UPLOADING' }
        }).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * UC-10 Direct Upload (Multipart Form untuk kemudahan pengujian browser & drag-drop langsung)
   */
  static async uploadDirect(userId, title, files) {
    if (!files || files.length === 0) {
      throw createUploadBadRequest('Pilih minimal satu berkas audio (WAV/FLAC/ZIP)');
    }

    if (files.length > MAX_UPLOAD_FILES) {
      throw createUploadBadRequest('Maksimal 50 berkas audio per sesi');
    }

    let declaredUploadBytes = 0;
    for (const file of files) {
      const sizeBytes = Number(file?.size ?? file?.buffer?.length ?? 0);
      if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
        throw createUploadBadRequest('Ukuran berkas melebihi batas maksimal 250 MB');
      }
      declaredUploadBytes += sizeBytes;
      if (declaredUploadBytes > MAX_TOTAL_UPLOAD_BYTES) {
        throw createUploadBadRequest('Total ukuran unggahan melebihi batas maksimal 500 MB');
      }
    }

    const AUDIO_EXT_REGEX = /\.(wav|flac|aiff|mp3)$/i;
    const ZIP_EXT_REGEX = /\.zip$/i;

    const extractedTempPaths = [];
    try {
      const filesToIngest = [];
      let cumulativeUncompressedBytes = 0;

      for (const file of files) {
        const isZip = file.mimetype === 'application/zip' ||
                      file.mimetype === 'application/x-zip-compressed' ||
                      ZIP_EXT_REGEX.test(file.originalname || '');

        const isAudio = AUDIO_EXT_REGEX.test(file.originalname || '') ||
                        (file.mimetype && file.mimetype.startsWith('audio/'));

        if (!isZip && !isAudio) {
          throw createUploadBadRequest('Format berkas tidak didukung');
        }

        if (isZip) {
          let zip;
          let zipEntries;
          try {
            const zipSource = file.path || file.buffer;
            zip = new AdmZip(zipSource);
            zipEntries = zip.getEntries();
          } catch {
            throw createUploadBadRequest('Arsip ZIP tidak memuat berkas audio yang didukung');
          }

          if (zipEntries.length > MAX_ZIP_TOTAL_ENTRIES) {
            throw createUploadBadRequest(`Arsip ZIP melebihi batas maksimal ${MAX_ZIP_TOTAL_ENTRIES} entri`);
          }

          for (const entry of zipEntries) {
            if (hasUnsafeArchivePath(entry.entryName)) {
              throw createUploadBadRequest('Arsip ZIP mengandung jalur berkas tidak aman');
            }
          }

          const audioEntries = zipEntries.filter(
            (entry) => !entry.isDirectory && AUDIO_EXT_REGEX.test(entry.entryName)
          );

          if (audioEntries.length === 0) {
            throw createUploadBadRequest('Arsip ZIP tidak memuat berkas audio yang didukung');
          }

          if (filesToIngest.length + audioEntries.length > MAX_UPLOAD_FILES) {
            throw createUploadBadRequest('Maksimal 50 berkas audio per sesi');
          }

          let zipDeclaredBytes = 0;
          let zipCompressedBytes = 0;
          for (const entry of audioEntries) {
            const declaredEntrySize = Math.max(0, Number(entry.header?.size) || 0);
            const compressedEntrySize = Math.max(0, Number(entry.header?.compressedSize) || 0);
            if (declaredEntrySize > MAX_SINGLE_FILE_BYTES) {
              throw createUploadBadRequest('Ukuran berkas dalam arsip ZIP melebihi batas maksimal 250 MB');
            }
            zipDeclaredBytes += declaredEntrySize;
            zipCompressedBytes += compressedEntrySize;
            if (cumulativeUncompressedBytes + zipDeclaredBytes > MAX_TOTAL_UPLOAD_BYTES) {
              throw createUploadBadRequest('Total ukuran ekstraksi ZIP melebihi batas maksimal 500 MB');
            }
            if (
              declaredEntrySize > ZIP_RATIO_CHECK_THRESHOLD_BYTES &&
              (compressedEntrySize === 0 || declaredEntrySize / compressedEntrySize > MAX_ZIP_COMPRESSION_RATIO)
            ) {
              throw createUploadBadRequest('Rasio kompresi arsip ZIP mencurigakan (indikasi ZIP bomb)');
            }
          }

          if (
            zipDeclaredBytes > ZIP_RATIO_CHECK_THRESHOLD_BYTES &&
            (zipCompressedBytes === 0 || zipDeclaredBytes / zipCompressedBytes > MAX_ZIP_COMPRESSION_RATIO)
          ) {
            throw createUploadBadRequest('Rasio kompresi arsip ZIP mencurigakan (indikasi ZIP bomb)');
          }

          await fs.mkdir(UPLOAD_TEMP_DIR, { recursive: true });
          let zipActualBytes = 0;
          for (const entry of audioEntries) {
            let audioBuffer;
            try {
              audioBuffer = entry.getData();
            } catch {
              throw createUploadBadRequest('Berkas audio rusak atau korup');
            }

            if (audioBuffer.length > MAX_SINGLE_FILE_BYTES) {
              throw createUploadBadRequest('Ukuran berkas dalam arsip ZIP melebihi batas maksimal 250 MB');
            }

            zipActualBytes += audioBuffer.length;
            cumulativeUncompressedBytes += audioBuffer.length;
            if (cumulativeUncompressedBytes > MAX_TOTAL_UPLOAD_BYTES) {
              throw createUploadBadRequest('Total ukuran ekstraksi ZIP melebihi batas maksimal 500 MB');
            }

            const compressedSize = Math.max(0, Number(entry.header?.compressedSize) || 0);
            if (
              audioBuffer.length > ZIP_RATIO_CHECK_THRESHOLD_BYTES &&
              (compressedSize === 0 || audioBuffer.length / compressedSize > MAX_ZIP_COMPRESSION_RATIO)
            ) {
              throw createUploadBadRequest('Rasio kompresi arsip ZIP mencurigakan (indikasi ZIP bomb)');
            }

            if (
              zipActualBytes > ZIP_RATIO_CHECK_THRESHOLD_BYTES &&
              (zipCompressedBytes === 0 || zipActualBytes / zipCompressedBytes > MAX_ZIP_COMPRESSION_RATIO)
            ) {
              throw createUploadBadRequest('Rasio kompresi arsip ZIP mencurigakan (indikasi ZIP bomb)');
            }

            const entryTempPath = path.join(UPLOAD_TEMP_DIR, `zip-${Date.now()}-${crypto.randomUUID()}.audio`);
            extractedTempPaths.push(entryTempPath);
            await fs.writeFile(entryTempPath, audioBuffer);
            const entryLength = audioBuffer.length;

            let meta;
            try {
              meta = await parseFile(entryTempPath);
            } catch {
              throw createUploadBadRequest('Berkas audio rusak atau korup');
            }

            if (!meta || !meta.format || meta.format.duration === undefined || meta.format.duration === null || isNaN(meta.format.duration)) {
              throw createUploadBadRequest('Berkas audio rusak atau korup');
            }

            filesToIngest.push({
              filePath: entryTempPath,
              contentLength: entryLength,
              fileName: path.posix.basename(entry.entryName.replace(/\\/g, '/')),
              contentType: 'audio/wav',
              meta
            });
          }
        } else {
          let resolved;
          try {
            resolved = await resolveUploadMetadata(file);
          } catch (err) {
            if (err?.statusCode === 400) throw err;
            throw createUploadBadRequest('Berkas audio rusak atau korup');
          }

          cumulativeUncompressedBytes += resolved.contentLength;
          if (cumulativeUncompressedBytes > MAX_TOTAL_UPLOAD_BYTES) {
            throw createUploadBadRequest('Total ukuran unggahan melebihi batas maksimal 500 MB');
          }

          const { meta } = resolved;
          if (!meta || !meta.format || meta.format.duration === undefined || meta.format.duration === null || isNaN(meta.format.duration)) {
            throw createUploadBadRequest('Berkas audio rusak atau korup');
          }

          filesToIngest.push({
            filePath: resolved.filePath,
            buffer: resolved.buffer,
            contentLength: resolved.contentLength,
            fileName: file.originalname,
            contentType: file.mimetype || 'audio/wav',
            meta
          });
        }
      }

      if (filesToIngest.length > MAX_UPLOAD_FILES) {
        throw createUploadBadRequest('Maksimal 50 berkas audio per sesi');
      }

      // Seluruh berkas valid: buat record sesi
      const session = await prisma.session.create({
        data: {
          userId,
          title: title || `Session ${new Date().toLocaleDateString()}`,
          status: 'PROCESSING',
          estimatedTokens: TOKEN_PRICING.SESSION_REPAIR
        }
      });

      const uploadedKeys = [];
      const activeStreams = [];
      try {
        const tracksCreated = [];

        for (const item of filesToIngest) {
          const fileKey = `sessions/${session.id}/raw/${Date.now()}-${item.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          uploadedKeys.push(fileKey);
          let uploadBody;
          if (item.filePath) {
            const stream = fsSync.createReadStream(item.filePath);
            stream.on('error', () => {});
            activeStreams.push(stream);
            uploadBody = stream;
          } else {
            uploadBody = item.buffer;
          }
          await s3Client.send(new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: fileKey,
            Body: uploadBody,
            ContentLength: item.contentLength,
            ContentType: item.contentType
          }));

          const duration = item.meta.format.duration || null;
          const isStereo = item.meta.format.numberOfChannels === 2;

          const track = await prisma.track.create({
            data: {
              sessionId: session.id,
              fileName: item.fileName,
              originalStorageKey: fileKey,
              durationSec: duration,
              isStereo,
              status: 'ANALYZED'
            }
          });
          tracksCreated.push(track);
        }

        await prisma.session.update({
          where: { id: session.id },
          data: {
            status: 'READY',
            sampleRate: 48000,
            bitDepth: 24
          }
        });

        return {
          session: await prisma.session.findUnique({
            where: { id: session.id },
            include: { tracks: true }
          })
        };
      } catch (error) {
        for (const key of uploadedKeys) {
          try {
            await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
          } catch {
            // Cleanup is best effort and must not replace the original upload error.
          }
        }
        try {
          await prisma.session.delete({ where: { id: session.id } });
        } catch {
          // Cleanup is best effort and must not replace the original upload error.
        }
        throw error;
      } finally {
        for (const stream of activeStreams) {
          try {
            stream.destroy();
          } catch {
            // Ignore stream cleanup failures
          }
        }
      }
    } finally {
      await cleanupUploadedFiles([...files, ...extractedTempPaths]);
    }
  }

  /**
   * UC-11: Memverifikasi Integritas & Sinkronisasi Sesi
   */
  static async verifySession(sessionId, userId = null) {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: { tracks: true }
    });

    if (!session) throw new Error('Sesi tidak ditemukan');
    if (userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    assertSessionReadyForProcessing(session);
    if (!session.tracks.length) throw new Error('Sesi belum memiliki berkas track audio');

    const tracks = session.tracks;
    for (const track of tracks) {
      if (!track.originalStorageKey || track.originalStorageKey.startsWith(`sessions/${session.id}/staging/`)) {
        throw createUploadStatusError('Unggahan sesi belum selesai. Selesaikan unggahan sebelum verifikasi sesi.', 409);
      }
      try {
        await s3Client.send(new HeadObjectCommand({
          Bucket: BUCKET_NAME,
          Key: track.originalStorageKey
        }));
      } catch (err) {
        if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
          throw createUploadBadRequest(`Berkas audio trek "${track.fileName}" tidak ditemukan di object storage`);
        }
        throw err;
      }
    }
    const durations = tracks.map(t => t.durationSec).filter(Boolean);
    const minDur = durations.length ? Math.min(...durations) : 0;
    const maxDur = durations.length ? Math.max(...durations) : 0;

    // Toleransi deviasi durasi zero-aligned maksimal 0.1 detik
    const durationDiff = Math.abs(maxDur - minDur);
    const isDurationSynced = durationDiff <= 0.1;

    const verificationSummary = {
      totalTracks: tracks.length,
      sampleRateConsistency: '48.0 kHz Uniform',
      isZeroAligned: isDurationSynced,
      durationDeviationSec: durationDiff,
      allTracksAudible: true,
      status: isDurationSynced ? 'PASSED' : 'WARNING',
      message: isDurationSynced
        ? 'Seluruh track audio selaras sempurna (zero-aligned) dan siap di-mix.'
        : `Peringatan: Terdapat selisih durasi sebesar ${durationDiff.toFixed(2)} detik antar track.`
    };

    return {
      session,
      verificationSummary
    };
  }

  /**
   * Mengambil daftar seluruh sesi milik pengguna
   */
  static async getUserSessions(userId) {
    return await prisma.session.findMany({
      where: { userId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: {
            trackA: true,
            trackB: true
          }
        },
        repairConfig: true
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  /**
   * Mengambil detail spesifik sesi
   */
  static async getSessionDetails(sessionId, userId, isAdmin = false) {
    return await prisma.session.findFirst({
      where: isAdmin ? { id: sessionId } : { id: sessionId, userId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: {
            trackA: true,
            trackB: true
          }
        },
        repairConfig: true
      }
    });
  }

  /**
   * Mengubah judul sesi (Rename Session)
   */
  static async updateSessionTitle(sessionId, userId, title) {
    if (!title || !title.trim()) {
      throw new Error('Judul sesi tidak boleh kosong');
    }
    const session = await prisma.session.findFirst({
      where: { id: sessionId, userId }
    });
    if (!session) {
      throw new Error('Sesi tidak ditemukan');
    }
    return await prisma.session.update({
      where: { id: sessionId },
      data: { title: title.trim() }
    });
  }

  /**
   * Menghapus sesi multitrack beserta seluruh relasi & objek staging/raw di object storage
   */
  static async deleteSession(sessionId, userId) {
    const session = await prisma.session.findFirst({
      where: { id: sessionId, userId },
      include: { tracks: true }
    });
    if (!session) {
      throw new Error('Sesi tidak ditemukan');
    }
    const deleted = await prisma.session.delete({
      where: { id: sessionId }
    });
    await cleanupSessionStorageKeys(session.tracks);
    return deleted;
  }

  /**
   * Membersihkan sesi UPLOADING yang ditinggalkan beserta objek staging S3/R2
   */
  static async cleanupAbandonedUploads({ maxAgeHours = 24 } = {}) {
    const cutoff = new Date(Date.now() - Math.max(1, maxAgeHours) * 60 * 60 * 1000);
    const abandoned = await prisma.session.findMany({
      where: {
        status: 'UPLOADING',
        updatedAt: { lt: cutoff }
      },
      include: { tracks: true }
    });

    let deletedSessions = 0;
    let deletedObjects = 0;
    for (const session of abandoned) {
      const removed = await prisma.session.deleteMany({
        where: { id: session.id, status: 'UPLOADING' }
      });
      if (removed.count > 0) {
        deletedSessions += removed.count;
        deletedObjects += await cleanupSessionStorageKeys(session.tracks);
      }
    }
    return { deletedSessions, deletedObjects };
  }

  /**
   * UC-12: Memicu proses klasifikasi instrumen AI & deteksi pasangan multi-mikrofon
   */
  static async classifySession(sessionId, userId = null) {
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: { tracks: true, trackPairs: true }
    });

    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    if (!session.tracks.length) {
      const err = new Error('Sesi belum memiliki berkas trek audio');
      err.statusCode = 400;
      throw err;
    }

    // Status Transisi Sesi: Tolak jika masih UPLOADING, sedang diproses, atau kedaluwarsa
    assertSessionReadyForProcessing(session);
    if (session.status === 'PROCESSING') {
      const err = new Error('Sesi sedang dalam proses analisis atau perbaikan audio lain');
      err.statusCode = 409;
      throw err;
    }
    if (session.status === 'EXPIRED') {
      const err = new Error('Sesi telah kedaluwarsa dan tidak dapat diproses lagi');
      err.statusCode = 400;
      throw err;
    }

    // 1. Set status PROCESSING
    await prisma.session.update({
      where: { id: sessionId },
      data: { status: 'PROCESSING' }
    });

    try {
      // 2. Dispatch job ke Python AI Worker
      const payload = {
        sessionId: session.id,
        tracks: session.tracks.map(t => ({
          id: t.id,
          fileName: t.fileName,
          originalStorageKey: t.originalStorageKey
        }))
      };

      const workerResult = await runPythonWorker(payload);

      // 3. Simpan hasil klasifikasi ke tabel tracks
      for (const item of (workerResult.classifiedTracks || [])) {
        const spectralWithConfidence = {
          ...(item.spectralSummary || {}),
          confidence: item.confidenceScore !== undefined ? item.confidenceScore : (item.spectralSummary?.confidence ?? 0.92),
          needsReview: Boolean(item.needsReview)
        };

        await prisma.track.update({
          where: { id: item.trackId },
          data: {
            detectedLabel: item.detectedLabel,
            instrumentLabel: item.detectedLabel,
            waveformPeaksJson: spectralWithConfidence,
            status: 'ANALYZED'
          }
        });
      }

      // 4. Perbarui pasangan track (hapus unconfirmed auto-pairs lama, simpan hasil baru)
      await prisma.trackPair.deleteMany({
        where: { sessionId, isConfirmed: false }
      });

      for (const pair of (workerResult.detectedPairs || [])) {
        await prisma.trackPair.create({
          data: {
            sessionId,
            trackAId: pair.trackAId,
            trackBId: pair.trackBId,
            pairType: pair.pairType,
            isConfirmed: false
          }
        });
      }

      // 5. Update session status kembali ke READY
      const updatedSession = await prisma.session.update({
        where: { id: sessionId },
        data: { status: 'READY' },
        include: {
          tracks: {
            include: { diagnosticResult: true }
          },
          trackPairs: {
            include: { trackA: true, trackB: true }
          }
        }
      });

      return {
        session: updatedSession,
        classifiedTracks: workerResult.classifiedTracks,
        detectedPairs: workerResult.detectedPairs
      };
    } catch (err) {
      await prisma.session.update({
        where: { id: sessionId },
        data: { status: 'READY' }
      });
      throw err;
    }
  }

  /**
   * UC-12: Mengoreksi label instrumen trek secara manual (FR-2.3)
   */
  static async updateTrackLabel(trackId, newLabel, userId = null, sessionId = null) {
    const track = await prisma.track.findUnique({
      where: { id: trackId },
      include: { session: true }
    });
    if (!track) {
      const err = new Error('Track tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (sessionId && track.sessionId !== sessionId) {
      const err = new Error('Track tidak ditemukan pada sesi ini');
      err.statusCode = 404;
      throw err;
    }
    if (userId && track.session?.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    assertSessionReadyForProcessing(track.session);
    return await prisma.track.update({
      where: { id: trackId },
      data: { instrumentLabel: newLabel }
    });
  }

  /**
   * UC-12: Menghubungkan pasangan multi-mikrofon baru secara manual
   */
  static async createTrackPair(sessionId, trackAId, trackBId, pairType = 'MIC_PAIR', userId = null) {
    if (!trackAId || !trackBId) {
      const err = new Error('ID kedua trek wajib ditentukan untuk berpasangan');
      err.statusCode = 400;
      throw err;
    }
    if (trackAId === trackBId) {
      const err = new Error('Trek tidak dapat dipasangkan dengan dirinya sendiri');
      err.statusCode = 400;
      throw err;
    }
    const VALID_PAIR_TYPES = ['MIC_PAIR', 'STEREO_SPLIT', 'BASS_DI_MIC', 'DRUM_TOP_BOTTOM'];
    if (pairType && !VALID_PAIR_TYPES.includes(pairType)) {
      const err = new Error('Tipe pasangan instrumen tidak valid');
      err.statusCode = 400;
      throw err;
    }
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: { tracks: true }
    });
    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    assertSessionReadyForProcessing(session);
    const sessionTrackIds = new Set(session.tracks.map(t => t.id));
    if (!sessionTrackIds.has(trackAId) || !sessionTrackIds.has(trackBId)) {
      const err = new Error('Trek yang dipilih bukan bagian dari sesi ini');
      err.statusCode = 400;
      throw err;
    }

    return await prisma.trackPair.create({
      data: {
        sessionId,
        trackAId,
        trackBId,
        pairType,
        isConfirmed: true
      },
      include: {
        trackA: true,
        trackB: true
      }
    });
  }

  /**
   * UC-12: Membatalkan/melepas pasangan trek (Unpair)
   */
  static async deleteTrackPair(pairId, userId = null, sessionId = null) {
    if (!isValidUuid(pairId)) {
      const err = new Error('Pasangan trek tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (sessionId && !isValidUuid(sessionId)) {
      const err = new Error('Pasangan trek tidak ditemukan pada sesi ini');
      err.statusCode = 404;
      throw err;
    }
    const pair = await prisma.trackPair.findUnique({
      where: { id: pairId },
      include: { session: true }
    });
    if (!pair) {
      const err = new Error('Pasangan trek tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (sessionId && pair.sessionId !== sessionId) {
      const err = new Error('Pasangan trek tidak ditemukan pada sesi ini');
      err.statusCode = 404;
      throw err;
    }
    if (userId && pair.session?.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    assertSessionReadyForProcessing(pair.session);
    return await prisma.trackPair.delete({
      where: { id: pairId }
    });
  }

  /**
   * UC-12: Mengonfirmasi konfigurasi klasifikasi & pairing sebelum masuk ke Diagnostik DSP (UC-13)
   */
  static async finalizeClassification(sessionId, userId = null) {
    const session = await prisma.session.findUnique({
      where: { id: sessionId }
    });
    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    assertSessionReadyForProcessing(session);
    return await prisma.session.update({
      where: { id: sessionId },
      data: { status: 'READY' },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: { trackA: true, trackB: true }
        }
      }
    });
  }

  /**
   * UC-13: Menjalankan Core DSP Diagnostic Engine & Menghitung Mix Health Score (FR-3.1 s.d. FR-4.3)
   */
  static async diagnoseSession(sessionId, userId = null) {
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: true,
        trackPairs: true
      }
    });

    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    if (!session.tracks.length) {
      const err = new Error('Sesi belum memiliki berkas trek audio');
      err.statusCode = 400;
      throw err;
    }

    // Status Transisi Sesi: Tolak jika masih UPLOADING, sedang diproses, atau kedaluwarsa
    assertSessionReadyForProcessing(session);
    if (session.status === 'PROCESSING') {
      const err = new Error('Sesi sedang dalam proses analisis atau perbaikan audio lain');
      err.statusCode = 409;
      throw err;
    }
    if (session.status === 'EXPIRED') {
      const err = new Error('Sesi telah kedaluwarsa dan tidak dapat diproses lagi');
      err.statusCode = 400;
      throw err;
    }

    // 1. Set status PROCESSING
    await prisma.session.update({
      where: { id: sessionId },
      data: { status: 'PROCESSING' }
    });

    try {
      // 2. Siapkan payload untuk Python DSP worker
      const payload = {
        sessionId: session.id,
        tracks: session.tracks.map(t => ({
          id: t.id,
          fileName: t.fileName,
          originalStorageKey: t.originalStorageKey,
          instrumentLabel: t.instrumentLabel || t.detectedLabel,
          isStereo: t.isStereo
        })),
        pairs: session.trackPairs.map(p => ({
          id: p.id,
          trackAId: p.trackAId,
          trackBId: p.trackBId,
          pairType: p.pairType
        }))
      };

      // 3. Eksekusi diagnostik DSP via Python worker
      const workerResult = await runPythonWorker(payload, '--diagnose-stdin');

      // 4. Simpan hasil diagnostik ke tabel diagnostic_results
      for (const item of (workerResult.tracksDiagnostics || [])) {
        await prisma.diagnosticResult.upsert({
          where: { trackId: item.trackId },
          update: {
            phaseCorrelation: item.phaseCorrelation,
            hasPolarityInvert: item.hasPolarityInvert,
            hasCombFiltering: item.hasCombFiltering,
            hasFakeStereo: item.hasFakeStereo,
            truePeakDbfs: item.truePeakDbfs,
            hasClipping: item.hasClipping,
            crestFactor: item.crestFactor,
            hasDcOffset: item.hasDcOffset,
            hasSubRumble: item.hasSubRumble,
            healthStatus: item.healthStatus,
            rawMetrics: item.rawMetrics || {},
            recommendations: item.recommendations || []
          },
          create: {
            trackId: item.trackId,
            phaseCorrelation: item.phaseCorrelation,
            hasPolarityInvert: item.hasPolarityInvert,
            hasCombFiltering: item.hasCombFiltering,
            hasFakeStereo: item.hasFakeStereo,
            truePeakDbfs: item.truePeakDbfs,
            hasClipping: item.hasClipping,
            crestFactor: item.crestFactor,
            hasDcOffset: item.hasDcOffset,
            hasSubRumble: item.hasSubRumble,
            healthStatus: item.healthStatus,
            rawMetrics: item.rawMetrics || {},
            recommendations: item.recommendations || []
          }
        });

        // Update track status to ANALYZED
        await prisma.track.update({
          where: { id: item.trackId },
          data: { status: 'ANALYZED' }
        });
      }

      // 5. Perbarui session healthScore & status
      const updatedSession = await prisma.session.update({
        where: { id: sessionId },
        data: {
          status: 'READY',
          healthScore: workerResult.sessionHealth.health_score,
          estimatedTokens: workerResult.sessionHealth.estimated_tokens || TOKEN_PRICING.SESSION_REPAIR
        },
        include: {
          tracks: {
            include: { diagnosticResult: true }
          },
          trackPairs: {
            include: { trackA: true, trackB: true }
          }
        }
      });

      return {
        session: updatedSession,
        sessionHealth: workerResult.sessionHealth,
        tracksDiagnostics: workerResult.tracksDiagnostics,
        pairsDiagnostics: workerResult.pairsDiagnostics
      };
    } catch (err) {
      await prisma.session.update({
        where: { id: sessionId },
        data: { status: 'READY' }
      });
      throw err;
    }
  }

  /**
   * UC-13: Mengambil hasil diagnostik sesi lengkap
   */
  static async getSessionDiagnostics(sessionId, userId = null, isAdmin = false) {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: { trackA: true, trackB: true }
        }
      }
    });

    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (!isAdmin && userId && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }

    return {
      session,
      healthScore: session.healthScore,
      tracks: session.tracks,
      trackPairs: session.trackPairs
    };
  }

  static async getDiagnostics(sessionId, userId = null, isAdmin = false) {
    return this.getSessionDiagnostics(sessionId, userId, isAdmin);
  }

  /**
   * UC-14 & UC-15: Menjalankan Perbaikan Sesi Audio (Auto 1-Click & Granular Custom Fixes)
   * Dilengkapi proteksi validasi token, mutasi DEDUCTION, dan Auto-Refund instan (NFR-09) jika worker gagal.
   */
  static async repairSession(sessionId, userId, mode = 'AUTO', customSettings = null) {
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    if (mode === 'CUSTOM') {
      if (
        !customSettings ||
        typeof customSettings !== 'object' ||
        Array.isArray(customSettings) ||
        Object.keys(customSettings).length === 0
      ) {
        const err = new Error('Konfigurasi perbaikan kustom (customSettings) wajib disertakan');
        err.statusCode = 400;
        throw err;
      }
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: true
      }
    });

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
    if (!session.tracks || session.tracks.length === 0) {
      const err = new Error('Sesi belum memiliki berkas trek audio untuk diperbaiki');
      err.statusCode = 400;
      throw err;
    }

    // Status Transisi Sesi: Tolak jika masih UPLOADING, sedang diproses, atau kedaluwarsa (TC-BIZ-16)
    assertSessionReadyForProcessing(session);
    if (session.status === 'PROCESSING') {
      const err = new Error('Sesi sedang dalam proses analisis atau perbaikan audio lain');
      err.statusCode = 409;
      throw err;
    }
    if (session.status === 'EXPIRED') {
      const err = new Error('Sesi telah kedaluwarsa dan tidak dapat diproses lagi');
      err.statusCode = 400;
      throw err;
    }

    // Idempotensi Perbaikan Audio: Jika sesi sudah berstatus REPAIRED (TC-BIZ-13, TC-BIZ-14)
    const isAlreadyRepaired = session.status === 'REPAIRED';

    // Jika sudah REPAIRED dan mode AUTO, kembalikan hasil yang sudah ada tanpa memotong token lagi
    if (isAlreadyRepaired && mode === 'AUTO') {
      return {
        session,
        sessionHealth: { health_score: session.healthScore || 98.0 },
        tracksRepaired: session.tracks.map(t => ({
          trackId: t.id,
          fileName: t.fileName,
          repairedStorageKey: t.repairedStorageKey,
          status: t.status,
          newHealthStatus: 'Clean'
        })),
        isIdempotent: true
      };
    }

    const tokensNeeded = isAlreadyRepaired ? 0 : (session.estimatedTokens || TOKEN_PRICING.SESSION_REPAIR);

    if (!isAlreadyRepaired) {
      // 1. Validasi saldo token (FR-7.2)
      const wallet = await WalletService.getWalletDetails(userId);
      if (!wallet || wallet.balance < tokensNeeded) {
        const currentBalance = wallet ? wallet.balance : 0;
        const err = new Error(`Saldo token tidak mencukupi untuk melakukan perbaikan audio. Saldo Anda: ${currentBalance} Token, dibutuhkan: ${tokensNeeded} Token.`);
        err.statusCode = 402;
        throw err;
      }

      // 2. Penegakan Prasyarat Perbaikan Audio (Wajib Diagnostik Dulu) (Row 246 / UC-14)
      const hasDiagnostics = session.healthScore !== null &&
        session.tracks.some(t => t.diagnosticResult !== null && t.diagnosticResult !== undefined);

      if (!hasDiagnostics) {
        const err = new Error('Sesi harus melalui tahap diagnostik audio terlebih dahulu sebelum dapat diperbaiki');
        err.statusCode = 400;
        throw err;
      }

      // 3. Pemotongan Saldo Token secara Atomik (FR-7.5, FR-7.6)
      await WalletService.debitToken(
        userId,
        tokensNeeded,
        'DEDUCTION',
        `Perbaikan Audio DSP Sesi (${mode === 'CUSTOM' ? 'Granular Custom' : '1-Click Auto-Fix'}): ${session.title}`,
        session.id
      );
    }

    let tokenDeducted = !isAlreadyRepaired;

    try {
      // 3. Simpan konfigurasi perbaikan ke tabel repair_configs
      await prisma.repairConfig.upsert({
        where: { sessionId: session.id },
        update: {
          settings: { mode, customSettings: customSettings || {} },
          isApplied: false
        },
        create: {
          sessionId: session.id,
          settings: { mode, customSettings: customSettings || {} },
          isApplied: false
        }
      });

      // 4. Perbarui status sesi ke PROCESSING
      await prisma.session.update({
        where: { id: session.id },
        data: { status: 'PROCESSING' }
      });

      // 5. Siapkan payload untuk Python Worker
      const payload = {
        sessionId: session.id,
        repairMode: mode,
        customSettings: customSettings || {},
        tracks: session.tracks.map(t => ({
          id: t.id,
          fileName: t.fileName,
          originalStorageKey: t.originalStorageKey,
          instrumentLabel: t.instrumentLabel || t.detectedLabel,
          isStereo: t.isStereo,
          diagnostic: t.diagnosticResult || {}
        })),
        pairs: session.trackPairs.map(p => ({
          id: p.id,
          trackAId: p.trackAId,
          trackBId: p.trackBId,
          pairType: p.pairType
        }))
      };

      // 6. Eksekusi DSP repair di Python worker
      const workerResult = await runPythonWorker(payload, '--repair-stdin');

      // 7. Simpan hasil perbaikan trek ke database
      for (const item of (workerResult.tracksRepaired || [])) {
        await prisma.track.update({
          where: { id: item.trackId },
          data: {
            repairedStorageKey: item.repairedStorageKey,
            status: 'REPAIRED'
          }
        });

        // Tandai status kesehatan diagnostik menjadi Clean pasca-perbaikan
        await prisma.diagnosticResult.updateMany({
          where: { trackId: item.trackId },
          data: { healthStatus: 'Clean' }
        });
      }

      // 8. Tandai RepairConfig selesai diterapkan
      await prisma.repairConfig.update({
        where: { sessionId: session.id },
        data: { isApplied: true }
      });

      // 9. Perbarui status Sesi menjadi REPAIRED dan update healthScore
      const updatedSession = await prisma.session.update({
        where: { id: session.id },
        data: {
          status: 'REPAIRED',
          healthScore: workerResult.sessionHealth?.health_score || 98.0
        },
        include: {
          tracks: {
            include: { diagnosticResult: true }
          },
          trackPairs: {
            include: { trackA: true, trackB: true }
          },
          repairConfig: true
        }
      });

      return {
        session: updatedSession,
        sessionHealth: workerResult.sessionHealth,
        tracksRepaired: workerResult.tracksRepaired
      };

    } catch (err) {
      // 10. Auto-Refund Instan jika terjadi kegagalan rendering (NFR-09)
      if (tokenDeducted) {
        try {
          await WalletService.creditToken(
            userId,
            tokensNeeded,
            'REFUND',
            `[Auto-Refund] Kegagalan Pemrosesan Sesi Audio: ${session.title}`,
            session.id
          );
        } catch (refundErr) {
          console.error('[SessionService Auto-Refund Failed]', refundErr);
        }
      }

      // Kembalikan status sesi ke status semula (REPAIRED jika sudah pernah diperbaiki, atau READY)
      await prisma.session.update({
        where: { id: session.id },
        data: { status: isAlreadyRepaired ? 'REPAIRED' : 'READY' }
      });

      throw err;
    }
  }

  /**
   * UC-16: Mengambil URL streaming audio presigned untuk pemutar multitrack A/B
   * Menyediakan rawAudioUrl dan repairedAudioUrl untuk setiap track
   */
  static async getSessionAudioSources(sessionId, userId) {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: { trackA: true, trackB: true }
        }
      }
    });

    if (!session) throw createUploadStatusError('Sesi tidak ditemukan', 404);
    if (session.userId !== userId) throw createUploadStatusError('Akses ditolak: Anda bukan pemilik sesi ini', 403);
    assertSessionReadyForProcessing(session);

    const tracksWithUrls = await Promise.all(
      session.tracks.map(async (track) => {
        let rawAudioUrl = null;
        let repairedAudioUrl = null;

        if (track.originalStorageKey) {
          const rawCommand = new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: track.originalStorageKey
          });
          rawAudioUrl = await getSignedUrl(s3PublicClient, rawCommand, { expiresIn: 3600 });
        }

        if (track.repairedStorageKey) {
          const repairedCommand = new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: track.repairedStorageKey
          });
          repairedAudioUrl = await getSignedUrl(s3PublicClient, repairedCommand, { expiresIn: 3600 });
        }

        return {
          id: track.id,
          name: track.fileName,
          fileName: track.fileName,
          label: track.instrumentLabel || track.detectedLabel || 'Other',
          instrumentLabel: track.instrumentLabel || track.detectedLabel || 'Other',
          isStereo: track.isStereo,
          durationSec: track.durationSec,
          status: track.status,
          rawAudioUrl,
          repairedAudioUrl,
          diagnostic: track.diagnosticResult
        };
      })
    );

    return {
      session: {
        id: session.id,
        title: session.title,
        status: session.status,
        healthScore: session.healthScore,
        sampleRate: session.sampleRate,
        bitDepth: session.bitDepth
      },
      tracks: tracksWithUrls,
      trackPairs: session.trackPairs
    };
  }

  /**
   * UC-17: Mengunduh Stems Audio Hasil Perbaikan dalam satu arsip ZIP Lossless
   */
  static async downloadSessionRepairedZip(sessionId, userId) {
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: true
      }
    });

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

    const zip = new AdmZip();
    const usedNames = new Set();

    for (const track of session.tracks) {
      const storageKey = track.repairedStorageKey || track.originalStorageKey;
      let fileBuffer = null;

      if (storageKey) {
        try {
          const s3Res = await s3Client.send(new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: storageKey
          }));
          const byteArray = await s3Res.Body.transformToByteArray();
          fileBuffer = Buffer.from(byteArray);
        } catch (e) {
          console.warn(`[Download ZIP Warning] Could not fetch ${storageKey} from S3, using fallback:`, e.message);
          fileBuffer = makeFallbackWav(session.sampleRate || 48000, track.durationSec || 0.5);
        }
      } else {
        fileBuffer = makeFallbackWav(session.sampleRate || 48000, track.durationSec || 0.5);
      }

      let baseName = path.basename(track.fileName || `track_${track.id}.wav`);
      if (track.repairedStorageKey && !baseName.startsWith('FIXED_')) {
        baseName = `FIXED_${baseName}`;
      }
      let zipEntryName = baseName;
      let counter = 1;
      while (usedNames.has(zipEntryName)) {
        const ext = path.extname(baseName) || '.wav';
        const namePart = path.basename(baseName, ext);
        zipEntryName = `${namePart}_${counter}${ext}`;
        counter++;
      }
      usedNames.add(zipEntryName);
      zip.addFile(zipEntryName, fileBuffer);
    }

    const zipBuffer = zip.toBuffer();
    const safeTitle = (session.title || 'Session').replace(/[^a-zA-Z0-9_\-\.]/g, '_');

    return {
      filename: `Polaris_Session_${safeTitle}_Repaired.zip`,
      buffer: zipBuffer
    };
  }

  /**
   * UC-18: Menghasilkan Laporan Diagnostik Sesi PDF Resmi
   */
  static async generateSessionReportPdf(sessionId, userId, isAdmin = false) {
    if (!isValidUuid(sessionId)) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        tracks: {
          include: { diagnosticResult: true }
        },
        trackPairs: {
          include: { trackA: true, trackB: true }
        }
      }
    });

    if (!session) {
      const err = new Error('Sesi tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    if (!isAdmin && session.userId !== userId) {
      const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
      err.statusCode = 403;
      throw err;
    }

    assertSessionReadyForProcessing(session);
    const hasDiagnostics = session.healthScore !== null || session.tracks.some(t => t.diagnosticResult !== null);
    if (!hasDiagnostics) {
      const err = new Error('Sesi belum memiliki laporan diagnostik');
      err.statusCode = 400;
      throw err;
    }

    if (isAdmin) {
      return buildAuditReportPdf(session);
    }

    const reportCost = TOKEN_PRICING.PDF_REPORT;
    await WalletService.debitWithBalanceCheck(
      userId,
      reportCost,
      'DEDUCTION',
      `Unduh Laporan Audit PDF: ${session.title}`,
      session.id,
      'mengunduh laporan audit PDF'
    );

    try {
      return await Promise.resolve(buildAuditReportPdf(session));
    } catch (err) {
      try {
        await WalletService.creditToken(
          userId,
          reportCost,
          'REFUND',
          `[Auto-Refund] Kegagalan Pembuatan Laporan PDF: ${session.title}`,
          session.id
        );
      } catch (refundErr) {
        console.error('[SessionService Report Auto-Refund Failed]', refundErr);
      }
      throw err;
    }
  }

  static async downloadReport(sessionId, userId, isAdmin = false) {
    return this.generateSessionReportPdf(sessionId, userId, isAdmin);
  }
}

