import { HeadObjectCommand } from '@aws-sdk/client-s3';
import prisma from '../../config/prisma.js';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { runPythonWorker } from '../pythonWorkerClient.js';
import { createUploadStatusError, assertSessionReadyForProcessing, createUploadBadRequest } from './sessionValidation.js';

/** Return the single shared format value, or null when the stems differ. */
export function commonFormatValue(values) {
  return new Set(values).size === 1 ? values[0] ?? null : null;
}

/**
 * Check whether the source stems agree on format and duration and contain audible data.
 * See UC-11.
 */
export async function verifySession(sessionId, userId) {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: { tracks: true }
  });

  if (!session) throw new Error('Sesi tidak ditemukan');
  if (userId && session.userId !== userId) {
    const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
    err.statusCode = 403;
    throw err;
  }
  assertSessionReadyForProcessing(session);
  if (!session.tracks.length) throw new Error('Sesi belum memiliki berkas track audio');

  const tracks = session.tracks;
  for (const track of tracks) {
    if (!track.originalStorageKey || track.originalStorageKey.startsWith(`sessions/${session.id}/staging/`)) {
      throw createUploadStatusError('Unggahan sesi belum selesai. Selesaikan unggahan sebelum verifikasi sesi.', 409);
    }
    try {
      await s3Client.send(new HeadObjectCommand({
        Bucket: BUCKET_NAME,
        Key: track.originalStorageKey
      }));
    } catch (err) {
      if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
        throw createUploadBadRequest(`Berkas audio trek "${track.fileName}" tidak ditemukan di object storage`);
      }
      throw err;
    }
  }
  const result = await runPythonWorker({
    tracks: tracks.map(({ fileName, originalStorageKey }) => ({ fileName, originalStorageKey }))
  }, '--verify-integrity-stdin');
  if (!Array.isArray(result?.tracks) || result.tracks.length !== tracks.length) {
    throw createUploadStatusError('Pemeriksaan audio sesi tidak lengkap', 502);
  }

  const scanned = result.tracks;
  const byDuration = scanned.toSorted((a, b) => a.frames / a.sampleRate - b.frames / b.sampleRate);
  const shortest = byDuration[0];
  const longest = byDuration.at(-1);
  // Compare exact fractions so a difference of one tenth of a second is inclusive.
  const durationNumerator = BigInt(longest.frames) * BigInt(shortest.sampleRate)
    - BigInt(shortest.frames) * BigInt(longest.sampleRate);
  const durationDenominator = BigInt(shortest.sampleRate) * BigInt(longest.sampleRate);
  const durationDiff = Number(durationNumerator) / Number(durationDenominator);
  const isDurationSynced = durationNumerator * 10n <= durationDenominator;

  const sampleRates = [...new Set(scanned.map(({ sampleRate }) => sampleRate))].sort((a, b) => a - b);
  const sampleRate = commonFormatValue(sampleRates);
  const bitDepth = commonFormatValue(scanned.map((track) => track.bitDepth));
  const rateLabels = sampleRates.map((rate) => `${(rate / 1000).toFixed(3).replace(/0{1,2}$/, '')} kHz`);
  const silentTracks = tracks.filter((_, index) => !scanned[index].audible).map(({ fileName }) => fileName);
  const warnings = [];
  if (!isDurationSynced) {
    warnings.push(`Terdapat selisih durasi sebesar ${Number(durationDiff.toFixed(6))} detik antar track.`);
  }
  if (sampleRates.length > 1) {
    warnings.push(`Sample rate antar stem berbeda (${rateLabels.join(', ')}). Gunakan 48 kHz.`);
  } else if (sampleRate !== 48000) {
    warnings.push(`Sample rate sesi ${rateLabels[0]}. Gunakan 48 kHz.`);
  }
  if (silentTracks.length > 0) {
    warnings.push(`Stem hening: ${silentTracks.join(', ')}.`);
  }

  const verificationSummary = {
    totalTracks: tracks.length,
    sampleRateConsistency: sampleRate === null ? rateLabels.join(' / ') : `${rateLabels[0]} Uniform`,
    isZeroAligned: isDurationSynced,
    durationDeviationSec: durationDiff,
    allTracksAudible: silentTracks.length === 0,
    status: warnings.length ? 'WARNING' : 'PASSED',
    message: warnings.length
      ? `Peringatan: ${warnings.join(' ')}`
      : 'Seluruh track audio selaras sempurna (zero-aligned) dan siap di-mix.'
  };

  // Refresh metadata for sessions uploaded before source formats were inspected.
  if (session.sampleRate !== sampleRate || session.bitDepth !== bitDepth) {
    await prisma.session.update({ where: { id: session.id }, data: { sampleRate, bitDepth } });
  }
  return {
    session: { ...session, sampleRate, bitDepth },
    verificationSummary
  };
}
