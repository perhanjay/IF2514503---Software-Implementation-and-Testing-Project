import crypto from 'crypto';
import fsSync from 'fs';
import path from 'path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME, ensureBucketExists } from '../../config/s3.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { WalletService } from '../walletService.js';
import { cleanupUploadedFiles } from '../../middlewares/upload.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { STEM_NAMES, createHttpError, sanitizeFileName } from './workbenchValidation.js';
import { cleanupWorkbenchStagingKey, signStorageUrl } from './workbenchStorage.js';
import { getJobRecord, saveSplitRecord } from './workbenchRecords.js';
import { autoRefundWorkbenchTokens } from './workbenchBilling.js';
import { validateUploadedAudio, validateStagedS3Audio } from './workbenchUpload.js';

/** Accept numbers and non-empty strings for later numeric validation. */
function isNumericInput(val) {
  return typeof val === 'number' || (typeof val === 'string' && val.trim() !== '');
}

/** Parse and validate the names and time ranges of the requested cuts. */
function parseSplitRegions(regionsInput) {
  // Accept either multipart JSON text or an already parsed region array.
  let parsed = regionsInput;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw createHttpError(400, 'Format JSON daftar region tidak valid');
    }
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 100) {
    throw createHttpError(400, 'Daftar region harus berupa array berisi 1 hingga 100 segmen');
  }

  return parsed.map((region, idx) => {
    if (!region || typeof region !== 'object' || Array.isArray(region)) {
      throw createHttpError(400, `Region ke-${idx + 1} tidak valid`);
    }
    const rawStart = region.startSec;
    const rawEnd = region.endSec;
    if (!isNumericInput(rawStart) || !isNumericInput(rawEnd)) {
      throw createHttpError(400, `Batas waktu region ke-${idx + 1} wajib berupa angka`);
    }
    const startSec = Number(rawStart);
    const endSec = Number(rawEnd);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
      throw createHttpError(400, `Rentang waktu region ke-${idx + 1} tidak valid`);
    }
    if (endSec - startSec < 0.01 - 1e-9) {
      throw createHttpError(400, `Durasi region ke-${idx + 1} minimal 0.01 detik`);
    }
    return {
      name: typeof region.name === 'string' ? region.name : '',
      startSec,
      endSec
    };
  });
}

/** Read the edge fade duration and enforce its supported range. */
function parseSplitFadeMs(fadeMsInput) {
  if (fadeMsInput === undefined || fadeMsInput === null || fadeMsInput === '') {
    return 15;
  }
  if (!isNumericInput(fadeMsInput)) {
    throw createHttpError(400, 'Parameter fadeMs harus berupa angka antara 0 hingga 100');
  }
  const num = Number(fadeMsInput);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw createHttpError(400, 'Parameter fadeMs harus berupa angka antara 0 hingga 100');
  }
  return num;
}

/** Validate the source and regions, charge for splitting, and save the exported assets. */
export async function splitAudio({
  userId,
  file,
  sourceStorageKey: stagedStorageKey,
  fileName: declaredFileName,
  jobId,
  stemName,
  regions,
  fadeMs
}) {
  const normalizedRegions = parseSplitRegions(regions);
  const parsedFadeMs = parseSplitFadeMs(fadeMs);
  const splitCost = TOKEN_PRICING.ASSET_SPLIT;

  let splitId;
  let sourceStorageKey;
  let sourceFileName;
  let sourceFormat = null;

  if (file) {
    try {
      sourceFormat = await validateUploadedAudio(file);
      await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');
      await ensureBucketExists();

      splitId = crypto.randomUUID();
      const safeName = sanitizeFileName(file.originalname);
      sourceStorageKey = `workbench/${userId}/split-${splitId}/source_${safeName}`;
      sourceFileName = file.originalname;

      await s3Client.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: sourceStorageKey,
          Body: file.buffer || fsSync.createReadStream(file.path),
          ContentLength: file.buffer ? file.buffer.length : Number(file.size),
          ContentType: file.mimetype || 'audio/wav'
        })
      );
    } finally {
      await cleanupUploadedFiles(file);
    }
  } else if (stagedStorageKey) {
    const validated = await validateStagedS3Audio(userId, stagedStorageKey, declaredFileName);
    await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');
    splitId = crypto.randomUUID();
    sourceStorageKey = stagedStorageKey;
    sourceFileName = validated.fileName;
    sourceFormat = validated.sourceFormat;
  } else if (jobId) {
    const job = await getJobRecord(jobId);
    if (job.userId !== userId) {
      throw createHttpError(403, 'Akses ditolak: Anda bukan pemilik pekerjaan ini');
    }
    if (job.status !== 'COMPLETED' || !Array.isArray(job.stems) || job.stems.length === 0) {
      throw createHttpError(400, 'Pemisahan stem belum selesai');
    }
    if (!stemName || !STEM_NAMES.includes(stemName)) {
      throw createHttpError(400, 'Nama stem tidak valid');
    }
    const targetStem = job.stems.find((s) => s.name === stemName);
    if (!targetStem) {
      throw createHttpError(404, 'Stem tidak ditemukan pada pekerjaan ini');
    }

    await WalletService.ensureSufficientBalance(userId, splitCost, 'pemecahan aset audio');

    splitId = crypto.randomUUID();
    sourceStorageKey = targetStem.storageKey;
    sourceFormat = job.sourceFormat || null;
    sourceFileName = `${stemName}${path.extname(targetStem.storageKey) || '.flac'}`;
  } else {
    throw createHttpError(400, 'Unggah berkas audio atau sertakan jobId stem');
  }

  // Charge only after the source and requested regions have passed validation.
  const debitResult = await WalletService.debitWithBalanceCheck(
    userId,
    splitCost,
    'DEDUCTION',
    `Asset Splitter (${normalizedRegions.length} region): ${sourceFileName}`,
    splitId,
    'pemecahan aset audio'
  );

  try {
    const result = await runPythonWorker(
      {
        splitId,
        userId,
        sourceStorageKey,
        fileName: sourceFileName,
        regions: normalizedRegions,
        fadeMs: parsedFadeMs
      },
      '--split-stdin',
      180000
    );

    // Store permanent object keys so later downloads can generate fresh signed URLs.
    const manifestAssets = (result.assets || []).map((asset) => ({
      name: asset.name,
      fileName: asset.fileName || `${asset.name}.flac`,
      storageKey: asset.storageKey,
      previewStorageKey: asset.previewStorageKey || null,
      durationSec: asset.durationSec
    }));

    await saveSplitRecord({
      splitId,
      userId,
      sourceFileName,
      sourceFormat,
      assets: manifestAssets
    });

    const signedAssets = await Promise.all(
      manifestAssets.map(async (asset) => {
        const audioUrl = await signStorageUrl(asset.storageKey);
        const previewAudioUrl = asset.previewStorageKey
          ? await signStorageUrl(asset.previewStorageKey)
          : audioUrl;
        return {
          ...asset,
          audioUrl,
          previewAudioUrl
        };
      })
    );

    return {
      splitId,
      sourceFileName,
      sourceFormat,
      fadeMs: parsedFadeMs,
      totalAssets: signedAssets.length,
      assets: signedAssets,
      tokensCharged: splitCost,
      walletBalance: debitResult.wallet.balance
    };
  } catch (err) {
    await autoRefundWorkbenchTokens(
      userId,
      splitCost,
      `[Auto-Refund] Kegagalan Asset Splitter: ${sourceFileName}`,
      splitId
    );
    throw err;
  } finally {
    await cleanupWorkbenchStagingKey(userId, stagedStorageKey);
  }
}
