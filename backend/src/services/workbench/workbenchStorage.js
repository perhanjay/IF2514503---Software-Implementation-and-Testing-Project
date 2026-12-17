import { GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { s3Client, s3PublicClient, BUCKET_NAME } from '../../config/s3.js';
import { createHttpError } from './workbenchValidation.js';

const PRESIGNED_URL_TTL_SEC = 7200;

/** Check that a storage key belongs to the current user's Workbench area. */
export function assertValidWorkbenchStorageKey(userId, storageKey) {
  if (
    !storageKey ||
    typeof storageKey !== 'string' ||
    storageKey.includes('..') ||
    !storageKey.startsWith(`workbench/${userId}/`)
  ) {
    throw createHttpError(403, 'Akses ditolak: berkas bukan milik Anda');
  }
}

/** Delete a temporary source only if it is in the user's staging area. */
export async function cleanupWorkbenchStagingKey(userId, storageKey) {
  if (typeof storageKey === 'string' && storageKey.startsWith(`workbench/${userId}/staging/`)) {
    await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: storageKey })).catch(() => {});
  }
}

/** Create a temporary read URL for a Workbench audio object. */
export async function signStorageUrl(storageKey) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: storageKey
  });
  return getSignedUrl(s3PublicClient, command, { expiresIn: PRESIGNED_URL_TTL_SEC });
}
