import prisma from '../../config/prisma.js';
import { createUploadStatusError } from './sessionValidation.js';
import { cleanupSessionStorageKeys } from './sessionStorage.js';

/** Load the user's sessions with their tracks and pair information. */
export async function getUserSessions(userId) {
  return await prisma.session.findMany({
    where: { userId },
    include: {
      tracks: {
        include: { diagnosticResult: true }
      },
      trackPairs: {
        include: {
          trackA: true,
          trackB: true
        }
      },
      repairConfig: true
    },
    orderBy: { createdAt: 'desc' }
  });
}

/** Read one session after checking ownership or admin access. */
export async function getSessionDetails(sessionId, userId, isAdmin) {
  return await prisma.session.findFirst({
    where: isAdmin ? { id: sessionId } : { id: sessionId, userId },
    include: {
      tracks: {
        include: { diagnosticResult: true }
      },
      trackPairs: {
        include: {
          trackA: true,
          trackB: true
        }
      },
      repairConfig: true
    }
  });
}

/** Rename an existing session owned by the caller. */
export async function updateSessionTitle(sessionId, userId, title) {
  if (!title || !title.trim()) {
    throw new Error('Judul sesi tidak boleh kosong');
  }
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId }
  });
  if (!session) {
    throw new Error('Sesi tidak ditemukan');
  }
  return await prisma.session.update({
    where: { id: sessionId },
    data: { title: title.trim() }
  });
}

/** Delete the session and then remove its associated storage objects. */
export async function deleteSession(sessionId, userId) {
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId },
    include: { tracks: true }
  });
  if (!session) {
    throw new Error('Sesi tidak ditemukan');
  }
  if (session.status === 'PROCESSING') {
    throw createUploadStatusError('Sesi sedang diproses. Tunggu hingga proses selesai sebelum menghapus sesi.', 409);
  }
  let deleted;
  try {
    // The snapshot must still match before deleting the session and cleaning its storage keys.
    deleted = await prisma.session.delete({
      where: { id: sessionId, userId, status: session.status, updatedAt: session.updatedAt }
    });
  } catch (err) {
    if (err.code === 'P2025') {
      throw createUploadStatusError('Status sesi berubah. Muat ulang sesi sebelum menghapusnya.', 409);
    }
    throw err;
  }
  await cleanupSessionStorageKeys(session.tracks);
  return deleted;
}

/** Remove old sessions that are still waiting for their uploads to finish. */
export async function cleanupAbandonedUploads(maxAgeHours) {
  const cutoff = new Date(Date.now() - Math.max(1, maxAgeHours) * 60 * 60 * 1000);
  const abandoned = await prisma.session.findMany({
    where: {
      status: 'UPLOADING',
      updatedAt: { lt: cutoff }
    },
    include: { tracks: true }
  });

  let deletedSessions = 0;
  let deletedObjects = 0;
  for (const session of abandoned) {
    // Recheck the upload state at deletion time before removing its storage objects.
    const removed = await prisma.session.deleteMany({
      where: { id: session.id, status: 'UPLOADING' }
    });
    if (removed.count > 0) {
      deletedSessions += removed.count;
      deletedObjects += await cleanupSessionStorageKeys(session.tracks);
    }
  }
  return { deletedSessions, deletedObjects };
}
