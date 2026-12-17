import prisma from '../../config/prisma.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createUploadStatusError, assertSessionReadyForProcessing, isValidUuid } from './sessionValidation.js';
import { emitAndSaveStudioProgress, startStudioAnalysisJob, settleStudioJob, failStudioJob, enqueueLeasedStudioJob, validateSessionForAsyncJob } from './studioJobs.js';

/**
 * Run AI classification and microphone pairing as a Studio background job.
 * See UC-12.
 */
export async function classifySession(sessionId, userId) {
  const session = await validateSessionForAsyncJob(sessionId, userId);
  const isRepaired = session.status === 'REPAIRED';
  const targetUserId = userId || session.userId;
  const job = await startStudioAnalysisJob(session, 'CLASSIFY');
  const { jobId, operation } = job;

  const initialJob = await emitAndSaveStudioProgress(targetUserId, sessionId, {
    jobId,
    operation,
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean klasifikasi instrumen AI...'
  });

  const payload = {
    sessionId: session.id,
    tracks: session.tracks.map((t) => ({
      id: t.id,
      fileName: t.fileName,
      originalStorageKey: t.originalStorageKey
    }))
  };

  enqueueLeasedStudioJob(job, async () => {
    try {
      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'PROCESSING',
        progress: 35,
        step: 'ANALYZING',
        message: 'Menjalankan klasifikasi instrumen AI & deteksi pasangan mikrofon...'
      });

      // Pass original stem references to Python and apply the results only after it returns.
      const workerResult = await runPythonWorker(payload);

      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'PROCESSING',
        progress: 80,
        step: 'SAVING',
        message: 'Menyimpan label instrumen dan pasangan mikrofon...'
      });

      const result = {
        message: 'Klasifikasi instrumen AI dan deteksi pasangan mikrofon selesai',
        classifiedTracks: workerResult.classifiedTracks ?? [],
        detectedPairs: workerResult.detectedPairs ?? []
      };
      // Publish the classification and job completion in the same transaction.
      const updatedSession = await settleStudioJob(job, 'COMPLETED', result, async (tx) => {
        for (const item of result.classifiedTracks) {
          const spectralWithConfidence = {
            ...(item.spectralSummary || {}),
            confidence: item.confidenceScore !== undefined ? item.confidenceScore : (item.spectralSummary?.confidence ?? 0.92),
            needsReview: Boolean(item.needsReview)
          };

          await tx.track.update({
            where: { id: item.trackId },
            data: {
              detectedLabel: item.detectedLabel,
              instrumentLabel: item.detectedLabel,
              waveformPeaksJson: spectralWithConfidence,
              ...(isRepaired ? {} : { status: 'ANALYZED' })
            }
          });
        }

        await tx.trackPair.deleteMany({ where: { sessionId, isConfirmed: false } });
        for (const pair of result.detectedPairs) {
          await tx.trackPair.create({
            data: {
              sessionId,
              trackAId: pair.trackAId,
              trackBId: pair.trackBId,
              pairType: pair.pairType,
              isConfirmed: false
            }
          });
        }

        return tx.session.update({
          where: { id: sessionId },
          data: { status: isRepaired ? 'REPAIRED' : 'READY' },
          include: {
            tracks: { include: { diagnosticResult: true } },
            trackPairs: { include: { trackA: true, trackB: true } },
            repairConfig: true
          }
        });
      });
      if (!updatedSession) return;

      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'COMPLETED',
        progress: 100,
        step: 'COMPLETED',
        session: updatedSession,
        ...result
      });
    } catch (err) {
      const result = await failStudioJob(job, session, err.message || 'Gagal menjalankan klasifikasi AI');
      if (!result) return;
      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'FAILED',
        progress: 100,
        step: 'FAILED',
        ...result
      });
    }
  });

  return {
    jobId: initialJob.jobId,
    sessionId,
    operation,
    status: 'QUEUED',
    progress: 10,
    session: { ...session, status: 'PROCESSING' }
  };
}

/**
 * Save the user's chosen instrument label for a track.
 * See UC-12, FR-2.3.
 */
export async function updateTrackLabel(trackId, newLabel, userId, sessionId) {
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
 * Link two tracks in the session as a user-selected pair.
 * See UC-12.
 */
export async function createTrackPair(sessionId, trackAId, trackBId, pairType, userId) {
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
  // Prevent a pair from linking a track belonging to another session.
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
 * Remove a pair after verifying access to its session.
 * See UC-12.
 */
export async function deleteTrackPair(pairId, userId, sessionId) {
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
 * Save the confirmed classification and decide which Studio stage follows.
 * See UC-12, UC-13.
 */
export async function finalizeClassification(sessionId, userId) {
  const include = {
    tracks: { include: { diagnosticResult: true } },
    trackPairs: { include: { trackA: true, trackB: true } }
  };
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include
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
  if (session.status === 'PROCESSING') {
    throw createUploadStatusError('Sesi sedang dalam proses analisis atau perbaikan audio lain', 409);
  }
  // | session.status === 'REPAIRED') return session;|Keep a later Studio state when classification
  // is confirmed again.
  if (session.status === 'READY' || session.status === 'REPAIRED') return session;

  try {
    return await prisma.session.update({
      where: { id: sessionId, status: session.status },
      data: { status: 'READY' },
      include
    });
  } catch (err) {
    if (err.code === 'P2025') {
      throw createUploadStatusError('Status sesi berubah. Silakan ulangi konfirmasi klasifikasi.', 409);
    }
    throw err;
  }
}
