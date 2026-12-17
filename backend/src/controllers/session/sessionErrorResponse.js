/** Send a JSON error while hiding internal server messages in production. */
export function sendSessionError(res, err, status, fallbackMsg) {
  const effectiveStatus = status || err?.statusCode || 500;
  const isProd = process.env.NODE_ENV === 'production';
  const message =
    isProd && effectiveStatus >= 500
      ? fallbackMsg
      : (err?.message || fallbackMsg);
  return res.status(effectiveStatus).json({ error: message });
}
