import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { parseBuffer, parseFile } from 'music-metadata';
import AdmZip from 'adm-zip';
import path from 'path';
import prisma from '../../config/prisma.js';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { cleanupUploadedFiles, UPLOAD_TEMP_DIR } from '../../middlewares/upload.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { MAX_UPLOAD_FILES, MAX_SINGLE_FILE_BYTES, MAX_TOTAL_UPLOAD_BYTES, createUploadBadRequest } from './sessionValidation.js';
import { S3_CONCURRENCY } from './sessionStorage.js';
import { commonFormatValue } from './sessionIntegrity.js';

const MAX_ZIP_TOTAL_ENTRIES = 200;
const MAX_ZIP_COMPRESSION_RATIO = 20;
const ZIP_RATIO_CHECK_THRESHOLD_BYTES = 10 * 1024 * 1024;

/** Identify archive paths that could escape the expected upload directory. */
function hasUnsafeArchivePath(entryName) {
  if (typeof entryName !== 'string' || !entryName || entryName.includes('\0')) return true;
  if (/^[a-zA-Z]:/.test(entryName) || entryName.startsWith('/') || entryName.startsWith('\\')) return true;
  return entryName.split(/[\\/]+/).some((segment) => segment === '..');
}

/** Read the audio metadata and reject unsupported or unreadable files. */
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

/**
 * Ingest multipart stems or a ZIP and store the validated tracks as a Studio session.
 * See UC-10.
 */
export async function uploadDirect(userId, title, files) {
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

        // Select supported audio entries before extracting any files.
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
        // Track extracted bytes as they arrive rather than relying only on the ZIP headers.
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

    // Create the session record only after all uploaded audio has passed validation.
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
      const uploadStamp = Date.now();
      await runWithConcurrency(filesToIngest, S3_CONCURRENCY, async (item, idx) => {
        const fileKey = `sessions/${session.id}/raw/${uploadStamp}-${idx}-${item.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        uploadedKeys.push(fileKey);
        let uploadBody;
        if (item.filePath) {
          const stream = fsSync.createReadStream(item.filePath);
          stream.on('error', /* Stop processing the ZIP entry if its input stream fails. */ () => {});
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

        await prisma.track.create({
          data: {
            sessionId: session.id,
            fileName: item.fileName,
            originalStorageKey: fileKey,
            durationSec: duration,
            isStereo,
            status: 'ANALYZED'
          }
        });
      });

      await prisma.session.update({
        where: { id: session.id },
        data: {
          status: 'READY',
          sampleRate: commonFormatValue(filesToIngest.map(({ meta }) => meta.format.sampleRate)),
          bitDepth: commonFormatValue(filesToIngest.map(({ meta }) => meta.format.bitsPerSample))
        }
      });

      const createdSession = await prisma.session.findUnique({
        where: { id: session.id },
        include: { tracks: true }
      });
      this.scheduleRawPreviewGeneration(session.id, createdSession?.tracks || []);
      return {
        session: createdSession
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
    // Clear both the multipart uploads and files created during extraction.
    await cleanupUploadedFiles([...files, ...extractedTempPaths]);
  }
}
