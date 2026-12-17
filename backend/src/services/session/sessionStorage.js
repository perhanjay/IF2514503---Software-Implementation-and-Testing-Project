import { DeleteObjectCommand, HeadObjectCommand, paginateListObjectsV2 } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from '../../config/s3.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { createUploadStatusError } from './sessionValidation.js';

export const S3_CONCURRENCY = 4;

/** Collect the storage objects connected to a session for deletion. */
export async function cleanupSessionStorageKeys(tracks = []) {
  const keys = [];
  for (const track of tracks || []) {
    for (const key of [track.originalStorageKey, track.repairedStorageKey, track.rawPreviewKey, track.repairedPreviewKey]) {
      if (key) keys.push(key);
    }
  }
  return deleteStorageKeys(keys);
}

/** Delete the supplied object keys with a limit on concurrent storage requests. */
async function deleteStorageKeys(keys) {
  let deletedObjects = 0;
  await runWithConcurrency(keys, S3_CONCURRENCY, async (key) => {
    try {
      await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
      deletedObjects += 1;
    } catch (err) {
      console.warn(`[Storage Cleanup Warning] Gagal menghapus objek ${key}:`, err.message);
    }
  });
  return deletedObjects;
}

/** Remove the objects staged by a failed or abandoned repair attempt. */
export async function cleanupRepairAttempt(prefix) {
  try {
    const keys = [];
    for await (const page of paginateListObjectsV2({ client: s3Client }, { Bucket: BUCKET_NAME, Prefix: prefix })) {
      for (const { Key } of page.Contents ?? []) keys.push(Key);
    }
    await deleteStorageKeys(keys);
  } catch (err) {
    console.warn(`[Storage Cleanup Warning] Gagal membersihkan repair ${prefix}:`, err.message);
  }
}

/** Remove masters and previews that were replaced by a completed repair. */
export async function cleanupSupersededRepairStorage(session, tracksRepaired) {
  const outputs = new Map(tracksRepaired.map((track) => [track.trackId, track]));
  const replaced = new Set();
  // Keep original stems, raw previews, and the latest repair output out of the deletion list.
  const retained = new Set();
  for (const track of session.tracks) {
    const output = outputs.get(track.id);
    retained.add(track.originalStorageKey);
    retained.add(track.rawPreviewKey);
    retained.add(output.repairedStorageKey);
    retained.add(output.repairedPreviewKey);
    replaced.add(track.repairedStorageKey);
    replaced.add(track.repairedPreviewKey);
  }
  const repairPrefix = `sessions/${session.id}/repaired/`;
  const legacyPreviewPrefix = `sessions/${session.id}/preview/repaired_`;
  await deleteStorageKeys([...replaced].filter((key) =>
    (key?.startsWith(repairPrefix) || key?.startsWith(legacyPreviewPrefix)) && !retained.has(key)
  ));
}

/** Recognize the object-storage responses for a missing key. */
export function isMissingStorageObject(err) {
  return err.name === 'NotFound' || err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404;
}

/** Create the conflict error used when a repaired master is missing. */
export function unavailableRepairMaster() {
  return Object.assign(
    createUploadStatusError('Satu atau lebih berkas audio hasil perbaikan tidak tersedia untuk diunduh. Pilih Pulihkan Hasil Repair.', 409),
    { code: 'REPAIR_MASTER_UNAVAILABLE' }
  );
}

/** Check that all repaired masters exist before reuse or export. */
export async function findAvailableRepairMasters(tracks, signal) {
  const originalKeys = new Set(tracks.flatMap(({ originalStorageKey, rawPreviewKey }) => [originalStorageKey, rawPreviewKey]));
  return runWithConcurrency(tracks, S3_CONCURRENCY, async ({ repairedStorageKey }) => {
    if (!repairedStorageKey?.trim() || originalKeys.has(repairedStorageKey)) return null;
    try {
      const { ContentLength } = await s3Client.send(
        new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: repairedStorageKey }), { abortSignal: signal }
      );
      return ContentLength > 0 ? repairedStorageKey : null;
    } catch (err) {
      if (isMissingStorageObject(err)) return null;
      throw err;
    }
  });
}
