export const MAX_UPLOAD_FILES = 50;
export const MAX_SINGLE_FILE_BYTES = 250 * 1024 * 1024;
export const MAX_TOTAL_UPLOAD_BYTES = 500 * 1024 * 1024;

/** Create a service error with the HTTP status the caller should return. */
export function createUploadStatusError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/** Reject analysis and repair while session files are still uploading. */
export function assertSessionReadyForProcessing(session) {
  if (session?.status === 'UPLOADING') {
    throw createUploadStatusError('Unggahan sesi belum selesai. Selesaikan unggahan sebelum memproses sesi.', 409);
  }
}

/** Create a bad-request error for invalid upload data. */
export function createUploadBadRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** Check that the identifier uses the expected UUID format. */
export const isValidUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
