import prisma from '../../config/prisma.js';
import { GoogleOAuthService } from '../../services/googleOAuthService.js';
import { TurnstileService } from '../../services/turnstileService.js';
import { signAuthToken, serializeAuthUser } from './authSessionPayload.js';

/**
 * Public provider availability discovery for login/register UI
 */
export function getAuthProviders(_req, res) {
  return res.json({
    googleEnabled: GoogleOAuthService.isConfigured(),
    ...TurnstileService.getPublicConfig()
  });
}

/**
 * Google OAuth 2.0 PKCE initiation
 */
export async function googleInit(_req, res) {
  try {
    const { url } = await GoogleOAuthService.createAuthorizationUrl();
    return res.redirect(302, url);
  } catch (err) {
    if (err?.statusCode === 503) {
      return res.status(503).json({ error: err.message });
    }
    console.error('[Google OAuth Init Error]', err);
    return res.status(500).json({ error: 'Gagal memulai autentikasi Google' });
  }
}

/**
 * Google OAuth 2.0 callback: verifies state/OIDC ID token, resolves/links user, and redirects with opaque code
 */
export async function googleCallback(req, res) {
  const appBaseUrl = GoogleOAuthService.getAppBaseUrl();
  /** Send the browser back to login with a frontend-readable OAuth error code. */
  const redirectError = (code) =>
    res.redirect(302, `${appBaseUrl}/login?oauthError=${encodeURIComponent(code)}`);

  try {
    if (req.query?.error) {
      const errorParam = String(req.query.error);
      const mapped = errorParam === 'access_denied' ? 'access_denied' : 'oauth_denied';
      return redirectError(mapped);
    }

    const profile = await GoogleOAuthService.verifyCallbackAndExtractProfile({
      code: req.query?.code,
      state: req.query?.state
    });

    const resolved = await GoogleOAuthService.resolveOrProvisionGoogleUser(profile);
    if (resolved.user.status === 'SUSPENDED') {
      return redirectError('suspended');
    }

    // Redirect with a short-lived handoff code instead of putting the session JWT in the URL.
    const exchangeCode = await GoogleOAuthService.createExchangeCode({
      userId: resolved.user.id
    });

    return res.redirect(
      302,
      `${appBaseUrl}/auth/google/callback?code=${encodeURIComponent(exchangeCode)}`
    );
  } catch (err) {
    const knownCodes = new Set([
      'invalid_state',
      'invalid_code',
      'unverified_email',
      'oauth_unconfigured'
    ]);
    const errorCode = knownCodes.has(err?.code) ? err.code : 'oauth_failed';
    console.error('[Google OAuth Callback Error]', err);
    return redirectError(errorCode);
  }
}

/**
 * Exchanges a single-use opaque OAuth handoff code for a Polaris JWT session
 */
export async function googleExchange(req, res) {
  try {
    const { code } = req.body;
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'Kode pertukaran OAuth tidak valid atau telah kedaluwarsa' });
    }

    // Consume the handoff code before creating a local session.
    const claimed = await GoogleOAuthService.consumeExchangeCode(code.trim());
    if (!claimed?.userId) {
      return res.status(400).json({ error: 'Kode pertukaran OAuth tidak valid atau telah kedaluwarsa' });
    }

    const user = await prisma.user.findUnique({
      where: { id: claimed.userId },
      include: { wallet: true }
    });

    if (!user) {
      return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
    }

    if (user.status === 'SUSPENDED') {
      return res.status(403).json({
        error: 'Akun Anda telah ditangguhkan oleh administrator. Silakan hubungi tim dukungan.',
        reason: user.statusReason
      });
    }

    const token = signAuthToken(user);

    return res.json({
      message: 'Login Google berhasil',
      token,
      user: serializeAuthUser(user),
      wallet: {
        balance: user.wallet?.balance ?? 0
      }
    });
  } catch (err) {
    console.error('[Google OAuth Exchange Error]', err);
    return res.status(500).json({ error: 'Gagal menyelesaikan autentikasi Google' });
  }
}
