import prisma from '../../config/prisma.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { emitAndSaveStudioProgress, startStudioAnalysisJob, settleStudioJob, failStudioJob, enqueueLeasedStudioJob, validateSessionForAsyncJob } from './studioJobs.js';

/** Create or update the stored metrics and recommendations for one stem. */
export function saveTrackDiagnostic(db, { trackId, rawMetrics, recommendations, ...diagnostic }) {
  // Keep the Prisma fields and the original metric details together for both diagnostic paths.
  const data = {
    phaseCorrelation: diagnostic.phaseCorrelation,
    hasPolarityInvert: diagnostic.hasPolarityInvert,
    hasCombFiltering: diagnostic.hasCombFiltering,
    hasFakeStereo: diagnostic.hasFakeStereo,
    truePeakDbfs: diagnostic.truePeakDbfs,
    hasClipping: diagnostic.hasClipping,
    crestFactor: diagnostic.crestFactor,
    hasDcOffset: diagnostic.hasDcOffset,
    hasSubRumble: diagnostic.hasSubRumble,
    healthStatus: diagnostic.healthStatus,
    rawMetrics: rawMetrics || {},
    recommendations: recommendations || []
  };
  return db.diagnosticResult.upsert({
    where: { trackId },
    update: data,
    create: { trackId, ...data }
  });
}

/**
 * Queue the DSP analysis and publish the session score when the worker finishes.
 * See UC-13.
 */
export async function diagnoseSession(sessionId, userId) {
  const session = await validateSessionForAsyncJob(sessionId, userId);
  const isRepaired = session.status === 'REPAIRED';
  const targetUserId = userId || session.userId;
  const job = await startStudioAnalysisJob(session, 'DIAGNOSE');
  const { jobId, operation } = job;

  const initialJob = await emitAndSaveStudioProgress(targetUserId, sessionId, {
    jobId,
    operation,
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean pemindaian diagnostik DSP...'
  });

  const payload = {
    sessionId: session.id,
    tracks: session.tracks.map((t) => ({
      id: t.id,
      fileName: t.fileName,
      // The worker uses this field for the selected diagnosis input.
      originalStorageKey: isRepaired ? t.repairedStorageKey : t.originalStorageKey,
      instrumentLabel: t.instrumentLabel || t.detectedLabel,
      isStereo: t.isStereo
    })),
    pairs: session.trackPairs.map((p) => ({
      id: p.id,
      trackAId: p.trackAId,
      trackBId: p.trackBId,
      pairType: p.pairType
    }))
  };

  enqueueLeasedStudioJob(job, async () => {
    try {
      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'PROCESSING',
        progress: 35,
        step: 'DIAGNOSING',
        message: 'Menjalankan Core DSP Diagnostic Engine (ITU-R BS.1770-4)...'
      });

      // Ask Python to analyze the selected audio for this run.
      const workerResult = await runPythonWorker(payload, '--diagnose-stdin');

      await emitAndSaveStudioProgress(targetUserId, sessionId, {
        jobId,
        operation,
        status: 'PROCESSING',
        progress: 80,
        step: 'SAVING',
        message: 'Menyimpan metrik diagnostik & Mix Health Score...'
      });

      const sessionHealth = isRepaired
        ? { ...workerResult.sessionHealth, estimated_tokens: 0 }
        : workerResult.sessionHealth;
      const result = {
        message: 'Pemindaian diagnostik DSP dan audit kesehatan sesi selesai',
        sessionHealth,
        tracksDiagnostics: workerResult.tracksDiagnostics ?? [],
        pairsDiagnostics: workerResult.pairsDiagnostics ?? []
      };
      // Save track metrics and the session score before marking the scan complete.
      const updatedSession = await settleStudioJob(job, 'COMPLETED', result, async (tx) => {
        for (const item of result.tracksDiagnostics) {
          await saveTrackDiagnostic(tx, item);
          if (!isRepaired) {
            await tx.track.update({
              where: { id: item.trackId },
              data: { status: 'ANALYZED' }
            });
          }
        }
        return tx.session.update({
          where: { id: sessionId },
          data: {
            status: isRepaired ? 'REPAIRED' : 'READY',
            healthScore: sessionHealth.health_score,
            estimatedTokens: isRepaired ? session.estimatedTokens : (sessionHealth.estimated_tokens || TOKEN_PRICING.SESSION_REPAIR)
          },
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
      const result = await failStudioJob(job, session, err.message || 'Gagal menjalankan diagnostik DSP');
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
 * Read the session, its track diagnostics, and its microphone pairs.
 * See UC-13.
 */
export async function getSessionDiagnostics(sessionId, userId, isAdmin) {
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
