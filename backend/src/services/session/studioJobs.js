import crypto from 'crypto';
import prisma from '../../config/prisma.js';
import redis, { isRedisReady } from '../../config/redis.js';
import { WalletService } from '../walletService.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { emitToUser } from '../../utils/socketEmitter.js';
import { createUploadStatusError, assertSessionReadyForProcessing, isValidUuid } from './sessionValidation.js';
import { S3_CONCURRENCY, cleanupRepairAttempt } from './sessionStorage.js';

const STUDIO_JOB_PREFIX = 'studio:job:';
const STUDIO_JOB_TTL_SECONDS = 86400;
const STUDIO_JOB_LEASE_MS = 30_000;
const STUDIO_JOB_HEARTBEAT_MS = 5_000;
const activeStudioJobs = new Set();
const pendingStudioJobPromises = new Map();
let studioJobChain = Promise.resolve();

/** Build the Redis key where clients read the session's current job status. */
function studioJobRedisKey(sessionId) {
  return `${STUDIO_JOB_PREFIX}${sessionId}`;
}

/** Save a status update in Redis and return the timestamped record. */
async function saveStudioJobState(sessionId, payload) {
  const record = {
    ...payload,
    sessionId,
    updatedAt: new Date().toISOString()
  };
  if (await isRedisReady()) {
    try {
      await redis.set(studioJobRedisKey(sessionId), JSON.stringify(record), 'EX', STUDIO_JOB_TTL_SECONDS);
    } catch (err) {
      console.warn(`[Studio Job Redis Warning] ${sessionId}:`, err.message);
    }
  }
  return record;
}

/** Publish Studio progress through Redis and the user's socket connection. */
export async function emitAndSaveStudioProgress(userId, sessionId, state) {
  if (state?.status === 'COMPLETED' || state?.status === 'FAILED') {
    activeStudioJobs.delete(sessionId);
  }
  const record = await saveStudioJobState(sessionId, state);
  const eventName =
    record.status === 'COMPLETED'
      ? 'session:completed'
      : record.status === 'FAILED'
        ? 'session:failed'
        : 'session:progress';
  emitToUser(userId, eventName, record);
  return record;
}

/** Build the identifier and status filter for a specific active job. */
function studioJobClaim({ sessionId, jobId }) {
  return { sessionId, jobId, status: 'PROCESSING' };
}

/** Calculate when the current job reservation expires. */
function studioJobLease() {
  return new Date(Date.now() + STUDIO_JOB_LEASE_MS);
}

/** Move the session into processing only if its state still matches what the caller read. */
export async function claimStudioSession(tx, session) {
  const claim = await tx.session.updateMany({
    where: { id: session.id, status: session.status, updatedAt: session.updatedAt },
    data: { status: 'PROCESSING' }
  });
  if (claim.count === 0) {
    throw createUploadStatusError('Sesi sedang dalam proses analisis atau perbaikan audio lain', 409);
  }
}

/** Save the durable processing job with a lease so another process can recover it. */
export function saveActiveStudioJob(tx, job) {
  const active = { ...job, status: 'PROCESSING', leaseUntil: studioJobLease(), result: {} };
  return tx.studioJob.upsert({ where: { sessionId: job.sessionId }, create: active, update: active });
}

/** Claim the session and save its new analysis job in one transaction. */
export async function startStudioAnalysisJob(session, operation) {
  const job = {
    sessionId: session.id,
    jobId: crypto.randomUUID(),
    operation,
    mode: null,
    previousStatus: session.status,
    tokensCharged: 0
  };
  await prisma.$transaction(async (tx) => {
    await claimStudioSession(tx, session);
    await saveActiveStudioJob(tx, job);
  });
  return job;
}

/** Commit completion or failure only if the job still owns the session. */
export async function settleStudioJob(job, status, result, updateSession, expiredAt) {
  return prisma.$transaction(async (tx) => {
    // The job transition fences late results and makes session changes atomic with completion.
    const claim = await tx.studioJob.updateMany({
      where: { ...studioJobClaim(job), ...(expiredAt ? { leaseUntil: { lte: expiredAt } } : {}) },
      data: { status, leaseUntil: null, result }
    });
    if (claim.count === 0) return null;
    return updateSession(tx);
  });
}

/** Restore the session and refund a failed repair through the job transaction. */
export async function failStudioJob(job, session, error, expiredAt) {
  const result = { error, message: error };
  if (job.operation === 'REPAIR') result.refunded = job.tokensCharged > 0;
  return settleStudioJob(job, 'FAILED', result, async (tx) => {
    if (result.refunded) {
      await WalletService.creditToken(
        session.userId, job.tokensCharged, 'REFUND',
        `[Auto-Refund] Kegagalan Pemrosesan Sesi Audio: ${session.title}`, job.sessionId, tx
      );
    }
    await tx.session.update({ where: { id: job.sessionId }, data: { status: job.previousStatus } });
    return result;
  }, expiredAt);
}

/** Use the durable job to fill in status when the Redis copy is missing or outdated. */
function readStudioJobStatus(job, session, cached) {
  if (!job || (job.status !== 'PROCESSING' && session.status === 'PROCESSING')) return cached;
  if (cached?.jobId === job.jobId && (job.status === 'PROCESSING' || cached.status === job.status)) return cached;

  return {
    jobId: job.jobId,
    sessionId: session.id,
    operation: job.operation,
    ...(job.operation === 'REPAIR' ? { mode: job.mode } : {}),
    status: job.status,
    progress: job.status === 'PROCESSING' ? 30 : 100,
    step: job.status,
    session,
    updatedAt: job.updatedAt.toISOString(),
    ...job.result
  };
}

/** Schedule background work on the local Studio queue and track its pending promise. */
function enqueueStudioBackgroundJob(sessionId, runner) {
  activeStudioJobs.add(sessionId);
  const jobPromise = studioJobChain
    .then(() => runner(), () => runner())
    .finally(() => {
      activeStudioJobs.delete(sessionId);
      if (pendingStudioJobPromises.get(sessionId) === jobPromise) {
        pendingStudioJobPromises.delete(sessionId);
      }
    });
  studioJobChain = jobPromise.catch(() => {});
  pendingStudioJobPromises.set(sessionId, jobPromise);
  return jobPromise;
}

/** Keep the job lease renewed while it waits and runs. */
export function enqueueLeasedStudioJob(job, runner) {
  // Renew even while waiting behind another operation in the local queue.
  const heartbeat = setInterval(() => {
    const leaseUntil = studioJobLease();
    prisma.studioJob.updateMany({
      where: { ...studioJobClaim(job), leaseUntil: { lt: leaseUntil } }, data: { leaseUntil }
    }).catch((err) => console.warn(`[Studio Job Lease Warning] ${job.jobId}:`, err.message));
  }, STUDIO_JOB_HEARTBEAT_MS);
  heartbeat.unref();

  enqueueStudioBackgroundJob(job.sessionId, runner).finally(() => clearInterval(heartbeat)).catch((err) => {
    console.warn(`[Studio Job Warning] ${job.jobId}:`, err.message);
  });
}

/** Check access and session state before starting a new background operation. */
export async function validateSessionForAsyncJob(
  sessionId,
  userId = null,
  { emptyTracksMsg = 'Sesi belum memiliki berkas trek audio', includeDiagnostic = false } = {}
) {
  if (!isValidUuid(sessionId)) {
    const err = new Error('Sesi tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      tracks: includeDiagnostic ? { include: { diagnosticResult: true } } : true,
      trackPairs: true,
      repairConfig: includeDiagnostic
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
  if (!session.tracks || session.tracks.length === 0) {
    const err = new Error(emptyTracksMsg);
    err.statusCode = 400;
    throw err;
  }

  assertSessionReadyForProcessing(session);
  // | activeStudioJobs.has(sessionId)) {|Use both the persisted state and this process's queue to
  // reject overlapping work.
  if (session.status === 'PROCESSING' || activeStudioJobs.has(sessionId)) {
    const err = new Error('Sesi sedang dalam proses analisis atau perbaikan audio lain');
    err.statusCode = 409;
    throw err;
  }
  if (session.status === 'EXPIRED') {
    const err = new Error('Sesi telah kedaluwarsa dan tidak dapat diproses lagi');
    err.statusCode = 400;
    throw err;
  }

  return session;
}

/** Wait for the session's currently queued operation, if any. */
export async function waitForSessionJob(sessionId) {
  const pending = pendingStudioJobPromises.get(sessionId);
  if (pending) {
    await pending;
  }
}

/** Settle expired Studio jobs and clean up unfinished repair output. */
export async function recoverInterruptedStudioJobs() {
  const expiredAt = new Date();
  const jobs = await prisma.studioJob.findMany({
    where: { status: 'PROCESSING', leaseUntil: { lte: expiredAt } },
    include: { session: { select: { userId: true, title: true } } },
    orderBy: { leaseUntil: 'asc' },
    take: 50
  });
  const interrupted = {
    REPAIR: 'Perbaikan audio terhenti. Silakan jalankan ulang.',
    CLASSIFY: 'Klasifikasi audio terhenti. Silakan jalankan ulang.',
    DIAGNOSE: 'Diagnosis audio terhenti. Silakan jalankan ulang.'
  };
  await runWithConcurrency(jobs, S3_CONCURRENCY, async (job) => {
    // Settle this exact expired lease so a newer or still-running job keeps its state.
    const result = await failStudioJob(job, job.session, interrupted[job.operation], expiredAt);
    if (result && job.operation === 'REPAIR') {
      await cleanupRepairAttempt(`sessions/${job.sessionId}/repaired/${job.jobId}/`);
    }
  });
}

/** Read the active job status for an authorized Studio caller. */
export async function getSessionJobStatus(sessionId, userId, isAdmin) {
  if (!isValidUuid(sessionId)) {
    throw createUploadStatusError('Sesi tidak ditemukan', 404);
  }

  const storedSession = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      tracks: { include: { diagnosticResult: true } },
      trackPairs: { include: { trackA: true, trackB: true } },
      repairConfig: true,
      studioJob: true
    }
  });

  if (!storedSession) {
    throw createUploadStatusError('Sesi tidak ditemukan', 404);
  }
  const { studioJob, ...session } = storedSession;
  if (!isAdmin && session.userId !== userId) {
    throw createUploadStatusError('Akses ditolak: Anda bukan pemilik sesi ini', 403);
  }

  let cached;
  if (await isRedisReady()) {
    try {
      const raw = await redis.get(studioJobRedisKey(sessionId));
      if (raw) cached = JSON.parse(raw);
    } catch (err) {
      console.warn(`[Studio Job Read Warning] ${sessionId}:`, err.message);
    }
  }
  // Use the persisted job as a fallback when Redis progress is missing or stale.
  const record = readStudioJobStatus(studioJob, session, cached);
  if (record) {
    if (record.status === 'COMPLETED' && !record.session) record.session = session;
    return record;
  }

  return {
    jobId: null,
    sessionId: session.id,
    operation: null,
    status: session.status === 'PROCESSING' ? 'PROCESSING' : session.status,
    progress: session.status === 'PROCESSING' ? 50 : 100,
    step: session.status,
    session,
    updatedAt: new Date().toISOString()
  };
}
