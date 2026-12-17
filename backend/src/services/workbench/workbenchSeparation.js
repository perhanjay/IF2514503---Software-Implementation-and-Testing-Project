import crypto from 'crypto';
import fsSync from 'fs';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME, ensureBucketExists } from '../../config/s3.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { WalletService } from '../walletService.js';
import { cleanupUploadedFiles } from '../../middlewares/upload.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createHttpError, sanitizeFileName } from './workbenchValidation.js';
import { cleanupWorkbenchStagingKey, signStorageUrl } from './workbenchStorage.js';
import {
  getJobRecord,
  saveJobRecord,
  deleteJobRecord,
  rememberActiveJob,
  forgetActiveJob,
  mergeJobUpdate
} from './workbenchRecords.js';
import { autoRefundWorkbenchTokens } from './workbenchBilling.js';
import { validateUploadedAudio, validateStagedS3Audio } from './workbenchUpload.js';

// In-process FIFO queue serializing heavy Demucs separation processes (concurrency = 1)
let separationQueueTail = Promise.resolve();

/** Run separation tasks one at a time within this API process. */
export function enqueueSeparationTask(taskFn) {
  const run = separationQueueTail.then(() => taskFn());
  separationQueueTail = run.catch(() => {});
  return run;
}

/** Add signed playback URLs for separated stems and available previews. */
async function attachStemUrls(stems = []) {
  return Promise.all(
    stems.map(async (stem) => {
      const audioUrl = await signStorageUrl(stem.storageKey);
      const previewAudioUrl = stem.previewStorageKey
        ? await signStorageUrl(stem.previewStorageKey)
        : audioUrl;
      // Use the same audio URL unless the stem has a separate untrimmed original.
      const originalAudioUrl =
        stem.isTrimmed && stem.originalStorageKey
          ? await signStorageUrl(stem.originalStorageKey)
          : audioUrl;
      return {
        name: stem.name,
        label: stem.label,
        storageKey: stem.storageKey,
        previewStorageKey: stem.previewStorageKey || null,
        audioUrl,
        previewAudioUrl,
        originalAudioUrl,
        durationSec: stem.durationSec,
        originalDurationSec: stem.originalDurationSec ?? stem.durationSec,
        isTrimmed: Boolean(stem.isTrimmed)
      };
    })
  );
}

/** Validate the source, charge for separation, and queue the Python worker. */
export async function startSeparation(userId, file, body) {
  try {
    let sourceFormat;
    let originalFileName;
    let sourceStorageKey;
    let jobId;
    const separationCost = TOKEN_PRICING.STEM_SEPARATION;

    if (!file && body?.sourceStorageKey) {
      const validated = await validateStagedS3Audio(userId, body.sourceStorageKey, body.fileName || body.name);
      sourceFormat = validated.sourceFormat;
      originalFileName = validated.fileName;
      sourceStorageKey = body.sourceStorageKey;
      await WalletService.ensureSufficientBalance(userId, separationCost, 'pemisahan stem AI');
      jobId = crypto.randomUUID();
    } else {
      sourceFormat = await validateUploadedAudio(file);
      await WalletService.ensureSufficientBalance(userId, separationCost, 'pemisahan stem AI');
      await ensureBucketExists();

      jobId = crypto.randomUUID();
      originalFileName = file.originalname;
      const safeName = sanitizeFileName(originalFileName);
      sourceStorageKey = `workbench/${userId}/${jobId}/source/${safeName}`;

      await s3Client.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: sourceStorageKey,
          Body: file.buffer || fsSync.createReadStream(file.path),
          ContentLength: file.buffer ? file.buffer.length : Number(file.size),
          ContentType: file.mimetype || 'audio/wav'
        })
      );
      await cleanupUploadedFiles(file);
    }

    const initialJob = {
      jobId,
      userId,
      fileName: originalFileName,
      sourceStorageKey,
      sourceFormat,
      status: 'QUEUED',
      progress: 0,
      stepMessage: 'Menunggu antrean pemrosesan',
      stems: [],
      tokenCost: separationCost,
      tokenRefunded: false,
      error: null,
      createdAt: new Date().toISOString()
    };

    // Make the job visible before charging and starting the background work.
    await saveJobRecord(initialJob);

    let debitResult;
    try {
      debitResult = await WalletService.debitWithBalanceCheck(
        userId,
        separationCost,
        'DEDUCTION',
        `AI Stem Separator: ${originalFileName}`,
        jobId,
        'pemisahan stem AI'
      );
    } catch (err) {
      await deleteJobRecord(jobId).catch(() => {});
      throw err;
    }

    rememberActiveJob(initialJob);
    enqueueSeparationTask(async () => {
      const redisKey = `workbench:job:${jobId}`;
      try {
        await mergeJobUpdate(jobId, {
          status: 'PROCESSING',
          progress: 5,
          stepMessage: 'Memulai pemisahan stem'
        });

        const result = await runPythonWorker(
          {
            jobId,
            userId,
            fileName: originalFileName,
            sourceStorageKey,
            redisKey
          },
          '--separate-stdin',
          600000
        );

        const stems = (result.stems || []).map((stem) => ({
          name: stem.name,
          label: stem.label,
          storageKey: stem.storageKey,
          originalStorageKey: stem.storageKey,
          previewStorageKey: stem.previewStorageKey || null,
          durationSec: stem.durationSec,
          originalDurationSec: stem.durationSec,
          isTrimmed: false
        }));

        await mergeJobUpdate(jobId, {
          status: 'COMPLETED',
          progress: 100,
          stepMessage: 'Pemisahan stem selesai',
          durationSec: result.durationSec,
          stems,
          error: null
        });
      } catch (err) {
        // Refund the separation charge when background processing fails.
        const refundRes = await autoRefundWorkbenchTokens(
          userId,
          separationCost,
          `[Auto-Refund] Kegagalan AI Stem Separator: ${originalFileName}`,
          jobId
        );
        await mergeJobUpdate(jobId, {
          status: 'FAILED',
          stepMessage: 'Pemisahan stem gagal',
          error: err.message || 'Gagal memisahkan stem audio',
          tokenRefunded: Boolean(refundRes)
        }).catch(() => {});
      } finally {
        forgetActiveJob(jobId);
        await cleanupWorkbenchStagingKey(userId, sourceStorageKey);
      }
    }).catch(() => {});

    return {
      jobId,
      status: 'QUEUED',
      fileName: originalFileName,
      tokensCharged: separationCost,
      walletBalance: debitResult.wallet.balance
    };
  } catch (err) {
    await cleanupUploadedFiles(file);
    throw err;
  }
}

/** Return the owner's job state and playback links for completed stems. */
export async function getJobStatus(jobId, userId) {
  const job = await getJobRecord(jobId);
  if (job.userId !== userId) {
    throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
  }

  const stems = await attachStemUrls(job.stems || []);
  return {
    jobId: job.jobId,
    fileName: job.fileName,
    sourceFormat: job.sourceFormat || null,
    status: job.status,
    progress: job.progress ?? 0,
    stepMessage: job.stepMessage || '',
    stems,
    tokenCost: job.tokenCost ?? TOKEN_PRICING.STEM_SEPARATION,
    tokenRefunded: Boolean(job.tokenRefunded),
    error: job.error || null
  };
}
