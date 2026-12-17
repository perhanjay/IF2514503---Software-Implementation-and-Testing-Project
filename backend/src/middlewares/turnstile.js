import { TurnstileService } from '../services/turnstileService.js';

/**
 * Express middleware enforcing Cloudflare Turnstile verification for a bound action.
 */
export function requireTurnstile(expectedAction = '') {
  // Use the action configured for this route when checking the browser's verification token.
  return async (req, res, next) => {
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : {};
      const token =
        typeof body.turnstileToken === 'string'
          ? body.turnstileToken
          : typeof body['cf-turnstile-response'] === 'string'
            ? body['cf-turnstile-response']
            : '';

      await TurnstileService.verifyToken({
        token,
        remoteIp: TurnstileService.extractClientIp(req),
        expectedAction
      });
      return next();
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 403;
      return res.status(status).json({
        error: err?.message || 'Verifikasi keamanan gagal',
        ...(err?.code ? { code: err.code } : {})
      });
    }
  };
}

export default requireTurnstile;
