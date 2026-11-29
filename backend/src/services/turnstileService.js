const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SITEVERIFY_TIMEOUT_MS = 5000;
const CLOUDFLARE_DUMMY_ALWAYS_PASS_SECRET = '1x0000000000000000000000000000000AA';

let fetchOverride = null;

function readEnv(name) {
  const raw = process.env[name];
  return typeof raw === 'string' ? raw.trim() : '';
}

function createTurnstileError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function readHeaderString(headers, key) {
  if (!headers || typeof headers !== 'object') return '';
  const raw = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(raw)) {
    return typeof raw[0] === 'string' ? raw[0].trim() : '';
  }
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

/**
 * Env-driven Cloudflare Turnstile verification and public readiness service.
 */
export class TurnstileService {
  static _setFetchForTest(fn) {
    fetchOverride = typeof fn === 'function' ? fn : null;
  }

  static getSiteKey() {
    return readEnv('TURNSTILE_SITE_KEY');
  }

  static getSecretKey() {
    return readEnv('TURNSTILE_SECRET_KEY');
  }

  static isConfigured() {
    return Boolean(this.getSiteKey() && this.getSecretKey());
  }

  static isPartiallyConfigured() {
    return Boolean(this.getSiteKey()) !== Boolean(this.getSecretKey());
  }

  static getPublicConfig() {
    const enabled = this.isConfigured();
    return {
      turnstileEnabled: enabled,
      turnstileSiteKey: enabled ? this.getSiteKey() : null
    };
  }

  static extractClientIp(req) {
    if (!req) return '';
    const cfIp = readHeaderString(req.headers, 'cf-connecting-ip');
    if (cfIp) return normalizeIp(cfIp);

    const forwarded = readHeaderString(req.headers, 'x-forwarded-for');
    if (forwarded) {
      const first = forwarded.split(',')[0];
      const normalized = normalizeIp(first);
      if (normalized) return normalized;
    }

    return normalizeIp(req.ip || req.socket?.remoteAddress || '');
  }

  /**
   * Verify a Cloudflare Turnstile response token against siteverify.
   */
  static async verifyToken({ token, remoteIp = '', expectedAction = '' } = {}) {
    if (this.isPartiallyConfigured()) {
      throw createTurnstileError(
        503,
        'turnstile_misconfigured',
        'Konfigurasi verifikasi keamanan tidak lengkap'
      );
    }

    if (!this.isConfigured()) {
      return { success: true, bypassed: true, action: null, hostname: null };
    }

    if (typeof token !== 'string' || !token.trim()) {
      throw createTurnstileError(
        400,
        'turnstile_missing',
        'Verifikasi keamanan wajib diselesaikan'
      );
    }

    const secretKey = this.getSecretKey();
    const params = new URLSearchParams({
      secret: secretKey,
      response: token.trim()
    });
    const cleanIp = normalizeIp(remoteIp);
    if (cleanIp) {
      params.set('remoteip', cleanIp);
    }

    const fetchImpl = fetchOverride || globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SITEVERIFY_TIMEOUT_MS);

    let response;
    let payload;
    try {
      response = await fetchImpl(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: controller.signal
      });
      if (!response || !response.ok) {
        throw createTurnstileError(
          503,
          'turnstile_unavailable',
          'Layanan verifikasi keamanan sedang tidak tersedia'
        );
      }
      payload = await response.json();
    } catch (err) {
      if (err?.code === 'turnstile_unavailable') throw err;
      throw createTurnstileError(
        503,
        'turnstile_unavailable',
        'Layanan verifikasi keamanan sedang tidak tersedia'
      );
    } finally {
      clearTimeout(timer);
    }

    if (!payload || payload.success !== true) {
      throw createTurnstileError(
        403,
        'turnstile_failed',
        'Verifikasi keamanan gagal atau kedaluwarsa. Silakan ulangi kembali.',
        { errorCodes: Array.isArray(payload?.['error-codes']) ? payload['error-codes'] : [] }
      );
    }

    const verifiedAction = typeof payload.action === 'string' ? payload.action.trim() : '';
    const isDummySecret = secretKey === CLOUDFLARE_DUMMY_ALWAYS_PASS_SECRET;
    if (expectedAction) {
      if (!verifiedAction && !isDummySecret) {
        throw createTurnstileError(
          403,
          'turnstile_action_mismatch',
          'Token verifikasi keamanan tidak sesuai untuk aksi ini.'
        );
      }
      if (verifiedAction && verifiedAction !== expectedAction) {
        throw createTurnstileError(
          403,
          'turnstile_action_mismatch',
          'Token verifikasi keamanan tidak sesuai untuk aksi ini.'
        );
      }
    }

    return {
      success: true,
      bypassed: false,
      action: verifiedAction || null,
      hostname: typeof payload.hostname === 'string' ? payload.hostname : null
    };
  }
}

export default TurnstileService;
