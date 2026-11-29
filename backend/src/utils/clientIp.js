import net from 'net';

/**
 * Normalizes IPv4-mapped IPv6 literals and validates an IP string cleanly.
 */
export function normalizeValidatedIp(raw) {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim();
  if (!candidate) return '';
  if (candidate.startsWith('::ffff:')) {
    candidate = candidate.slice(7);
  }
  return net.isIP(candidate) ? candidate : '';
}

/**
 * Resolves the trusted client IP for rate limiting and login lockouts.
 * Uses Express proxy-validated req.ip (never trusting unverified forwarded headers),
 * honoring CF-Connecting-IP only when TRUST_CLOUDFLARE_PROXY=true.
 */
export function resolveClientIp(req) {
  if (!req) return '127.0.0.1';

  if (process.env.TRUST_CLOUDFLARE_PROXY === 'true') {
    const cfHeader = req.headers?.['cf-connecting-ip'];
    const cfRaw = Array.isArray(cfHeader) ? cfHeader[0] : cfHeader;
    const cfIp = normalizeValidatedIp(cfRaw);
    if (cfIp) return cfIp;
  }

  const expressIp = normalizeValidatedIp(req.ip);
  if (expressIp) return expressIp;

  const socketIp = normalizeValidatedIp(req.socket?.remoteAddress);
  return socketIp || '127.0.0.1';
}
