export const STEM_NAMES = ['vocals', 'drums', 'bass', 'other'];

/** Create an error that carries the status the HTTP handler should send. */
export function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/** Check that the value uses the expected UUID format. */
export function isValidUuid(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Replace unsupported characters before using the name in a file path. */
export function sanitizeFileName(name) {
  return String(name || 'audio.wav').replace(/[^a-zA-Z0-9._-]/g, '_');
}
