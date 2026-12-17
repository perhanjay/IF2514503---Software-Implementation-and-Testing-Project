import crypto from 'crypto';
import prisma from '../../config/prisma.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { WalletService } from '../walletService.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createUploadStatusError } from './sessionValidation.js';
import { cleanupRepairAttempt, cleanupSupersededRepairStorage, findAvailableRepairMasters } from './sessionStorage.js';
import { emitAndSaveStudioProgress, claimStudioSession, saveActiveStudioJob, settleStudioJob, failStudioJob, enqueueLeasedStudioJob, validateSessionForAsyncJob } from './studioJobs.js';
import { saveTrackDiagnostic } from './sessionDiagnostics.js';

/**
 * Queue a Studio repair, track its token charge, and publish only a complete result.
 * See UC-14, UC-15, NFR-09.
 */
export async function repairSession(sessionId, userId, mode, customSettings) {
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

  const session = await validateSessionForAsyncJob(sessionId, userId, {
    emptyTracksMsg: 'Sesi belum memiliki berkas trek audio untuk diperbaiki',
    includeDiagnostic: true
  });

  // Omitted DC, rumble and gain settings retain the worker's enabled defaults.
  if (mode === 'CUSTOM' && session.tracks.every(({ id }) => {
    const options = customSettings[id];
    return options?.removeDcOffset === false && options.filterSubRumble === false &&
      options.gainStaging === false && !options.flipPolarity && !options.alignDelay && !options.fixFakeStereo;
  })) {
    throw createUploadStatusError('Aktifkan minimal satu modul perbaikan kustom.');
  }

  const isAlreadyRepaired = session.status === 'REPAIRED';
  const previousStatus = isAlreadyRepaired ? 'REPAIRED' : 'READY';
  const isAutoRecovery = isAlreadyRepaired && mode === 'AUTO';

  if (isAutoRecovery) {
    // Reuse a completed repair only when all of its masters are still available.
    const masters = await findAvailableRepairMasters(session.tracks);
    if (masters.every(Boolean)) {
      return {
        session,
        sessionHealth: { health_score: session.healthScore, estimated_tokens: 0 },
        tracksRepaired: session.tracks.map((t) => ({
          trackId: t.id,
          fileName: t.fileName,
          repairedStorageKey: t.repairedStorageKey,
          status: t.status,
          newHealthStatus: t.diagnosticResult?.healthStatus ?? null
        })),
        isIdempotent: true
      };
    }
  }

  const tokensNeeded = isAlreadyRepaired ? 0 : (session.estimatedTokens || TOKEN_PRICING.SESSION_REPAIR);

  if (!isAlreadyRepaired) {
    const wallet = await WalletService.getWalletDetails(userId);
    if (!wallet || wallet.balance < tokensNeeded) {
      const currentBalance = wallet ? wallet.balance : 0;
      const err = new Error(`Saldo token tidak mencukupi untuk melakukan perbaikan audio. Saldo Anda: ${currentBalance} Token, dibutuhkan: ${tokensNeeded} Token.`);
      err.statusCode = 402;
      throw err;
    }

    const hasDiagnostics = session.healthScore !== null &&
      session.tracks.some((t) => t.diagnosticResult !== null && t.diagnosticResult !== undefined);

    if (!hasDiagnostics) {
      const err = new Error('Sesi harus melalui tahap diagnostik audio terlebih dahulu sebelum dapat diperbaiki');
      err.statusCode = 400;
      throw err;
    }
  }

  const appliedConfig = session.repairConfig;
  const repairSettings = isAutoRecovery && appliedConfig?.isApplied && appliedConfig.settings?.mode === 'CUSTOM'
    ? appliedConfig.settings
    : { mode, customSettings: customSettings || {} };

  const jobId = crypto.randomUUID();
  const job = { sessionId: session.id, jobId, operation: 'REPAIR', mode, previousStatus, tokensCharged: tokensNeeded };
  // A debit can only commit with a durable job that can later be refunded.
  await prisma.$transaction(async (tx) => {
    await claimStudioSession(tx, session);
    if (!isAlreadyRepaired) {
      await WalletService.debitToken(
        userId,
        tokensNeeded,
        'DEDUCTION',
        `Perbaikan Audio DSP Sesi (${mode === 'CUSTOM' ? 'Granular Custom' : '1-Click Auto-Fix'}): ${session.title}`,
        session.id,
        tx
      );
    }

    if (!isAlreadyRepaired || !session.repairConfig?.isApplied) {
      const pendingConfig = { settings: repairSettings, isApplied: false };
      await tx.repairConfig.upsert({
        where: { sessionId: session.id },
        update: pendingConfig,
        create: { sessionId: session.id, ...pendingConfig }
      });
    }
    await saveActiveStudioJob(tx, job);
  });

  const initialJob = await emitAndSaveStudioProgress(userId, session.id, {
    jobId,
    operation: 'REPAIR',
    mode,
    status: 'QUEUED',
    progress: 10,
    step: 'QUEUED',
    message: 'Menyiapkan antrean perbaikan audio DSP...'
  });

  const payload = {
    sessionId: session.id,
    repairJobId: jobId,
    repairMode: repairSettings.mode,
    customSettings: repairSettings.customSettings,
    refreshSourceDiagnostics: isAutoRecovery && repairSettings.mode === 'AUTO',
    tracks: session.tracks.map((t) => ({
      id: t.id,
      fileName: t.fileName,
      originalStorageKey: t.originalStorageKey,
      instrumentLabel: t.instrumentLabel || t.detectedLabel,
      isStereo: t.isStereo,
      diagnostic: t.diagnosticResult || {}
    })),
    pairs: session.trackPairs.map((p) => ({
      id: p.id,
      trackAId: p.trackAId,
      trackBId: p.trackBId,
      pairType: p.pairType
    }))
  };

  enqueueLeasedStudioJob(job, async () => {
    let completed;
    try {
      await emitAndSaveStudioProgress(userId, session.id, {
        jobId,
        operation: 'REPAIR',
        mode,
        status: 'PROCESSING',
        progress: 30,
        step: 'PROCESSING',
        message: 'Memproses perbaikan sinyal audio & enkoding FLAC 24-bit...'
      });

      const workerResult = await runPythonWorker(payload, '--repair-stdin');
      // Check that the worker accounted for every expected track before publishing anything.
      const tracksRepaired = workerResult?.tracksRepaired;
      const expectedTrackIds = new Set(payload.tracks.map(({ id }) => id));
      const repairedKeys = new Set();
      if (!Array.isArray(tracksRepaired) || tracksRepaired.length !== expectedTrackIds.size) {
        throw new Error('Hasil perbaikan worker tidak lengkap untuk sesi ini');
      }
      for (const item of tracksRepaired) {
        if (!expectedTrackIds.delete(item?.trackId) ||
            typeof item.repairedStorageKey !== 'string' ||
            !item.repairedStorageKey.trim() ||
            repairedKeys.has(item.repairedStorageKey)) {
          throw new Error('Hasil perbaikan worker tidak lengkap atau tidak valid untuk sesi ini');
        }
        repairedKeys.add(item.repairedStorageKey);
      }
      const { sessionHealth, tracksDiagnostics, pairsDiagnostics } = workerResult;
      const diagnosticsByTrack = new Map((tracksDiagnostics || []).map((item) => [item.trackId, item]));
      if (!Number.isFinite(sessionHealth?.health_score) || diagnosticsByTrack.size !== tracksRepaired.length ||
          tracksRepaired.some(({ trackId }) => !diagnosticsByTrack.get(trackId)?.healthStatus)) {
        throw new Error('Hasil diagnosis master perbaikan tidak lengkap untuk sesi ini');
      }

      await emitAndSaveStudioProgress(userId, session.id, {
        jobId,
        operation: 'REPAIR',
        mode,
        status: 'PROCESSING',
        progress: 80,
        step: 'SAVING',
        message: 'Menyimpan stem hasil perbaikan & preview proxy...'
      });

      const result = {
        message: mode === 'CUSTOM'
          ? 'Perbaikan kustom DSP sesi berhasil diterapkan'
          : 'Perbaikan otomatis DSP sesi berhasil diterapkan',
        sessionHealth,
        tracksDiagnostics,
        pairsDiagnostics,
        tracksRepaired
      };
      // Publish the new repair keys and diagnostics together after the job claim succeeds.
      const updatedSession = await settleStudioJob(job, 'COMPLETED', result, async (tx) => {
        for (const item of tracksRepaired) {
          await tx.track.update({
            where: { id: item.trackId },
            data: {
              repairedStorageKey: item.repairedStorageKey,
              repairedPreviewKey: item.repairedPreviewKey || null,
              status: 'REPAIRED'
            }
          });

          await saveTrackDiagnostic(tx, diagnosticsByTrack.get(item.trackId));
        }

        await tx.repairConfig.update({
          where: { sessionId: session.id },
          data: { settings: repairSettings, isApplied: true }
        });

        return tx.session.update({
          where: { id: session.id },
          data: {
            status: 'REPAIRED',
            healthScore: sessionHealth.health_score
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
      });
      if (!updatedSession) {
        await cleanupRepairAttempt(`sessions/${session.id}/repaired/${jobId}/`);
        return;
      }

      completed = {
        jobId,
        operation: 'REPAIR',
        mode,
        status: 'COMPLETED',
        progress: 100,
        step: 'COMPLETED',
        session: updatedSession,
        ...result
      };
    } catch (err) {
      const result = await failStudioJob(job, session, err.message || 'Gagal memproses perbaikan audio DSP');
      if (!result) return;
      await cleanupRepairAttempt(`sessions/${session.id}/repaired/${jobId}/`);
      await emitAndSaveStudioProgress(userId, session.id, {
        jobId,
        operation: 'REPAIR',
        mode,
        status: 'FAILED',
        progress: 100,
        step: 'FAILED',
        ...result
      });
      return;
    }
    // Remove older files only after their replacements have been committed.
    await cleanupSupersededRepairStorage(session, completed.tracksRepaired);
    await emitAndSaveStudioProgress(userId, session.id, completed);
  });
  return {
    jobId: initialJob.jobId,
    sessionId: session.id,
    operation: 'REPAIR',
    mode,
    status: 'QUEUED',
    progress: 10,
    tokensCharged: tokensNeeded,
    session: { ...session, status: 'PROCESSING' }
  };
}
