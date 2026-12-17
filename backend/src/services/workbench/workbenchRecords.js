import redis, { isRedisReady } from '../../config/redis.js';
import { createHttpError, isValidUuid } from './workbenchValidation.js';

const WORKBENCH_JOB_TTL_SEC = 86400;

const activeSeparationJobs = new Map();

/** Require a ready Redis connection before reading or writing a Workbench record. */
async function ensureRedisConnected() {
  const ready = await isRedisReady();
  if (!ready) {
    throw createHttpError(503, 'Layanan antrean Redis tidak tersedia');
  }
}

/** Merge Redis progress with metadata kept for the running job. */
async function readJobRecord(jobId) {
  const activeJob = activeSeparationJobs.get(jobId);
  const raw = await redis.get(`workbench:job:${jobId}`);
  // Worker progress can recreate a missing Redis record without the job metadata.
  return raw ? { ...activeJob, ...JSON.parse(raw) } : activeJob;
}

/** Find a Workbench job or return a not-found error. */
export async function getJobRecord(jobId) {
  if (!isValidUuid(jobId)) {
    throw createHttpError(404, 'Pekerjaan workbench tidak ditemukan');
  }
  await ensureRedisConnected();
  const job = await readJobRecord(jobId);
  if (!job) {
    throw createHttpError(404, 'Pekerjaan workbench tidak ditemukan');
  }
  return job;
}

/** Save a job and apply the Workbench record expiration. */
export async function saveJobRecord(job) {
  await ensureRedisConnected();
  await redis.set(`workbench:job:${job.jobId}`, JSON.stringify(job), 'EX', WORKBENCH_JOB_TTL_SEC);
}

/** Delete a job record from Redis. */
export function deleteJobRecord(jobId) {
  return redis.del(`workbench:job:${jobId}`);
}

/** Keep the metadata of a queued or running job in memory. */
export function rememberActiveJob(job) {
  activeSeparationJobs.set(job.jobId, job);
}

/** Discard a job's in-memory metadata when it finishes. */
export function forgetActiveJob(jobId) {
  activeSeparationJobs.delete(jobId);
}

/** Apply a new status or progress update without losing existing metadata. */
export async function mergeJobUpdate(jobId, patch) {
  await ensureRedisConnected();
  const job = await readJobRecord(jobId);
  const merged = { ...job, ...patch };
  await redis.set(`workbench:job:${jobId}`, JSON.stringify(merged), 'EX', WORKBENCH_JOB_TTL_SEC);
  activeSeparationJobs.set(jobId, merged);
  return merged;
}

/** Read the stored manifest for a completed split. */
export async function getSplitRecord(splitId) {
  if (!isValidUuid(splitId)) {
    throw createHttpError(404, 'Manifest pemecahan audio tidak ditemukan');
  }
  await ensureRedisConnected();
  const raw = await redis.get(`workbench:split:${splitId}`);
  if (!raw) {
    throw createHttpError(404, 'Manifest pemecahan audio tidak ditemukan');
  }
  return JSON.parse(raw);
}

/** Store the manifest used by later split asset downloads. */
export async function saveSplitRecord(manifest) {
  await ensureRedisConnected();
  await redis.set(`workbench:split:${manifest.splitId}`, JSON.stringify(manifest), 'EX', WORKBENCH_JOB_TTL_SEC);
}
