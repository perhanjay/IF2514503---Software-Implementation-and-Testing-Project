import crypto from 'crypto';
import path from 'path';
import { CopyObjectCommand } from '@aws-sdk/client-s3';
import prisma from '../../config/prisma.js';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { STEM_NAMES, createHttpError } from './workbenchValidation.js';
import { getJobRecord } from './workbenchRecords.js';

const STEM_INSTRUMENT_LABELS = {
  vocals: 'Vocals: Lead',
  drums: 'Drums: Overhead',
  bass: 'Bass',
  other: 'Other'
};

const MAX_SYNC_DURATION_DRIFT_SEC = 0.1;

/** Copy selected aligned stems and previews into a new Studio session. */
export async function sendJobToSession(jobId, userId, { title, stemNames }) {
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
  // Keep the requested order and check that each named stem exists in the job.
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

  // Create the Studio session and its copied track records together.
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
