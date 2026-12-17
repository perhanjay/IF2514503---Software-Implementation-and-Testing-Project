import crypto from 'crypto';
import { PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import path from 'path';
import prisma from '../../config/prisma.js';
import { s3Client, s3PublicClient, BUCKET_NAME } from '../../config/s3.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { ALLOWED_AUDIO_CONTAINERS, parseS3AudioMetadata } from '../../utils/s3AudioMeta.js';
import { MAX_UPLOAD_FILES, MAX_SINGLE_FILE_BYTES, MAX_TOTAL_UPLOAD_BYTES, createUploadStatusError, createUploadBadRequest, isValidUuid } from './sessionValidation.js';
import { S3_CONCURRENCY } from './sessionStorage.js';
import { commonFormatValue } from './sessionIntegrity.js';

const ALLOWED_STANDALONE_AUDIO_EXTS = new Set(['.wav', '.flac', '.mp3', '.aiff']);
const AUDIO_MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.aiff': 'audio/aiff'
};

/** Encode a path component for the object-storage copy header. */
function encodeRfc3986Component(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Build the encoded bucket and key used to copy an uploaded object. */
function encodeCopySource(bucket, key) {
  const encodedKey = key.split('/').map((segment) => encodeRfc3986Component(segment)).join('/');
  return `${bucket}/${encodedKey}`;
}

/**
 * Create a pending Studio session and sign upload URLs for its staging files.
 * See UC-10.
 */
export async function initSession(userId, title, filesMetadata) {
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

  // Create the session and pending track records together.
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

  // Give each track a signed PUT URL for its own staging key.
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
 * Validate staged audio and promote it to the session's permanent raw storage.
 * See UC-10.
 */
export async function completeUpload(sessionId, userId) {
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
    // Allow only one completion request to take ownership of finalizing this upload.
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
    const inspectionOutcomes = await runWithConcurrency(session.tracks, S3_CONCURRENCY, async (track) => {
      try {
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

        return {
          actualSize,
          inspected: {
            track,
            alreadyPromoted,
            stagingKey: key,
            durationSec,
            isStereo: meta.format.numberOfChannels === 2,
            sampleRate: meta.format.sampleRate,
            bitDepth: meta.format.bitsPerSample
          }
        };
      } catch (err) {
        return { error: err };
      }
    });

    let cumulativeBytes = 0;
    const inspectedTracks = [];
    for (const outcome of inspectionOutcomes) {
      if (outcome.error) throw outcome.error;
      cumulativeBytes += outcome.actualSize;
      if (cumulativeBytes > MAX_TOTAL_UPLOAD_BYTES) {
        throw createUploadBadRequest('Total ukuran unggahan melebihi batas maksimal 500 MB');
      }
      inspectedTracks.push(outcome.inspected);
    }

    const toPromote = inspectedTracks.filter((item) => !item.alreadyPromoted);
    const stamp = Date.now();
    await runWithConcurrency(toPromote, S3_CONCURRENCY, async (item) => {
      const safeName = item.track.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const rawKey = `sessions/${session.id}/raw/${stamp}-${item.track.id.slice(0, 8)}-${safeName}`;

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
    });

    const updatedSession = await prisma.session.update({
      where: { id: session.id },
      data: {
        status: 'READY',
        sampleRate: commonFormatValue(inspectedTracks.map((track) => track.sampleRate)),
        bitDepth: commonFormatValue(inspectedTracks.map((track) => track.bitDepth))
      },
      include: { tracks: true }
    });

    this.scheduleRawPreviewGeneration(updatedSession.id, updatedSession.tracks);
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
