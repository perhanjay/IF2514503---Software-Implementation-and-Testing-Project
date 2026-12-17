import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import path from 'path';
import prisma from '../../config/prisma.js';
import { s3PublicClient, BUCKET_NAME } from '../../config/s3.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createUploadStatusError, assertSessionReadyForProcessing, isValidUuid } from './sessionValidation.js';

/** Check that the preview belongs to the master selected for the current repair. */
function currentRepairPreviewKey(sessionId, { id, repairedStorageKey, repairedPreviewKey }) {
  const repairPrefix = `sessions/${sessionId}/repaired/`;
  if (!repairedPreviewKey || !repairedStorageKey?.startsWith(repairPrefix)) return repairedPreviewKey;

  // Legacy repairs put previews in a separate directory. Job-scoped pairs share a track directory.
  const [jobId, trackId] = repairedStorageKey.slice(repairPrefix.length).split('/', 2);
  if (!isValidUuid(jobId) || trackId !== id) return repairedPreviewKey;

  return path.posix.dirname(repairedPreviewKey) === path.posix.dirname(repairedStorageKey)
    ? repairedPreviewKey
    : null;
}

/** Generate and save lightweight previews for original stems. */
export async function generateRawPreviews(sessionId, tracks) {
  // Generate previews only for tracks whose original object is available by key.
  const eligible = (tracks || []).filter((t) => t?.id && t?.originalStorageKey);
  if (!sessionId || eligible.length === 0) return [];
  try {
    const workerResult = await runPythonWorker(
      {
        sessionId,
        tracks: eligible.map((t) => ({
          id: t.id,
          originalStorageKey: t.originalStorageKey
        }))
      },
      '--preview-stdin',
      180000
    );
    const previews = Array.isArray(workerResult?.previews) ? workerResult.previews : [];
    for (const item of previews) {
      if (item?.trackId && item?.rawPreviewKey && typeof prisma.track?.updateMany === 'function') {
        await prisma.track.updateMany({
          where: { id: item.trackId, sessionId },
          data: { rawPreviewKey: item.rawPreviewKey }
        }).catch(() => {});
      }
    }
    return previews;
  } catch (err) {
    console.warn(`[Session Raw Preview Warning] Sesi ${sessionId}:`, err.message);
    return [];
  }
}

/** Queue preview generation after upload without delaying the user's response. */
export function scheduleRawPreviewGeneration(sessionId, tracks) {
  if (process.env.NODE_ENV === 'test' && process.env.POLARIS_GENERATE_RAW_PREVIEWS !== 'true') {
    return;
  }
  Promise.resolve()
    .then(() => this.generateRawPreviews(sessionId, tracks))
    .catch(() => {});
}

/**
 * Return signed URLs for the original stems, repaired masters, and previews.
 * See UC-16.
 */
export async function getSessionAudioSources(sessionId, userId) {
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

  /** Build a fresh signed read URL for one audio object. */
  const signKey = async (key) => {
    if (!key) return null;
    return getSignedUrl(
      s3PublicClient,
      new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }),
      { expiresIn: 3600 }
    );
  };

  const tracksWithUrls = await Promise.all(
    session.tracks.map(async (track) => {
      const [rawAudioUrl, repairedAudioUrl, signedRawPreviewUrl, signedRepairedPreviewUrl] = await Promise.all([
        signKey(track.originalStorageKey),
        signKey(track.repairedStorageKey),
        signKey(track.rawPreviewKey),
        signKey(currentRepairPreviewKey(session.id, track))
      ]);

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
        rawPreviewUrl: signedRawPreviewUrl || rawAudioUrl,
        repairedPreviewUrl: signedRepairedPreviewUrl || repairedAudioUrl,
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
