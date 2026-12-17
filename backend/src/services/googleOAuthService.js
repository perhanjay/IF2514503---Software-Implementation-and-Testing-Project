import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import redis, { isRedisReady } from '../config/redis.js';
import prisma from '../config/prisma.js';
import { isGuestEmail } from '../config/guest.js';
import { createVerifiedUserWithWelcomeGrant } from './verifiedUserService.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_TTL_SEC = 600;
const EXCHANGE_TTL_MS = 2 * 60 * 1000;
const EXCHANGE_TTL_SEC = 120;

let nowOverride = null;
let oauthClientFactoryOverride = null;

/** Read the OAuth clock, including a test override when present. */
function nowMs() {
  return typeof nowOverride === 'function' ? nowOverride() : Date.now();
}

/** Detect when OAuth may fall back to its test storage. */
function isTestEnv() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.includes('--test')
  );
}

/** Hash a short-lived OAuth token before storing or looking it up. */
function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

/** Build an OAuth error with an HTTP status and a public error code. */
function createOAuthError(message, { statusCode = 400, code = 'oauth_failed' } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/** Create a store for short-lived, single-use OAuth values. */
function createEphemeralTokenStore({ redisPrefix, ttlMs, ttlSec }) {
  const memoryMap = new Map();

  /** Remove expired tokens from the in-memory store. */
  function pruneExpired(currentNow = nowMs()) {
    for (const [key, entry] of memoryMap.entries()) {
      if (!entry || currentNow > entry.expiresAt) {
        memoryMap.delete(key);
      }
    }
  }

  return {
    /** Create a one-time token and store its payload under the token hash. */
    async issue(payload) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashToken(rawToken);
      const createdAt = nowMs();
      const record = { ...payload, createdAt, expiresAt: createdAt + ttlMs };

      let storedInRedis = false;
      try {
        if (!isTestEnv() && (await isRedisReady())) {
          await redis.set(`${redisPrefix}${tokenHash}`, JSON.stringify(record), 'EX', ttlSec);
          storedInRedis = true;
        }
      } catch {
        // Fallback handled by bounded in-memory store below
      }

      if (!storedInRedis) {
        pruneExpired(createdAt);
        memoryMap.set(tokenHash, record);
      }

      return rawToken;
    },

    /** Read and consume a one-time token so it cannot be redeemed twice. */
    async claim(rawToken) {
      if (!rawToken || typeof rawToken !== 'string' || !rawToken.trim()) {
        return null;
      }

      const currentNow = nowMs();
      const tokenHash = hashToken(rawToken.trim());

      if (!isTestEnv()) {
        try {
          if (await isRedisReady()) {
            let raw;
            try {
              raw = await redis.getdel(`${redisPrefix}${tokenHash}`);
            } catch {
              return null;
            }
            if (raw) {
              let parsed;
              try {
                parsed = JSON.parse(raw);
              } catch {
                return null;
              }
              if (!parsed || (parsed.expiresAt && currentNow > parsed.expiresAt)) {
                return null;
              }
              return parsed;
            }
            // Also check in-memory fallback only if token was issued during a brief Redis outage
          }
        } catch {
          // Redis fallback handled below
        }
      }

      const memoryEntry = memoryMap.get(tokenHash);
      memoryMap.delete(tokenHash);
      if (!memoryEntry || currentNow > memoryEntry.expiresAt) {
        return null;
      }
      return memoryEntry;
    },

    /** Empty the ephemeral store for cleanup. */
    async clear() {
      memoryMap.clear();
      try {
        if (!isTestEnv() && (await isRedisReady())) {
          const keys = await redis.keys(`${redisPrefix}*`);
          if (keys.length > 0) {
            await redis.del(...keys);
          }
        }
      } catch {
        // Ignore Redis cleanup failure
      }
    },

    /** Count the token records currently in memory. */
    getMemorySize() {
      return memoryMap.size;
    }
  };
}

const stateStore = createEphemeralTokenStore({
  redisPrefix: 'auth:oauth:state:',
  ttlMs: STATE_TTL_MS,
  ttlSec: STATE_TTL_SEC
});

const exchangeStore = createEphemeralTokenStore({
  redisPrefix: 'auth:oauth:code:',
  ttlMs: EXCHANGE_TTL_MS,
  ttlSec: EXCHANGE_TTL_SEC
});

/** Read the configured Google credentials and callback URL. */
function readConfig() {
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.GOOGLE_REDIRECT_URI || '').trim()
  };
}

/** Build the Google client used to authorize and validate login attempts. */
function getOAuthClient() {
  const { clientId, clientSecret, redirectUri } = readConfig();
  if (!clientId || !clientSecret || !redirectUri) {
    throw createOAuthError('Autentikasi Google OAuth belum dikonfigurasi pada server.', {
      statusCode: 503,
      code: 'oauth_unconfigured'
    });
  }
  if (typeof oauthClientFactoryOverride === 'function') {
    return oauthClientFactoryOverride({ clientId, clientSecret, redirectUri });
  }
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

export class GoogleOAuthService {
  /**
   * Returns true only when all required Google OAuth server credentials are configured.
   */
  static isConfigured() {
    const { clientId, clientSecret, redirectUri } = readConfig();
    return Boolean(clientId && clientSecret && redirectUri);
  }

  /**
   * Returns a validated http/https frontend base URL for OAuth redirect construction.
   */
  static getAppBaseUrl() {
    const fallback = 'http://localhost:5173';
    const raw = (process.env.APP_BASE_URL || process.env.CLIENT_URL || fallback).trim();
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fallback;
      }
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    } catch {
      return fallback;
    }
  }

  /**
   * Generates a Google OAuth 2.0 authorization URL bound to a 10-minute CSRF state and S256 PKCE verifier.
   */
  static async createAuthorizationUrl() {
    // Load the provider settings used to bind the next callback to this sign-in request.
    const { clientId, redirectUri } = readConfig();
    if (!this.isConfigured()) {
      throw createOAuthError('Autentikasi Google OAuth belum dikonfigurasi pada server.', {
        statusCode: 503,
        code: 'oauth_unconfigured'
      });
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = await stateStore.issue({ codeVerifier });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account'
    });

    return {
      url: `${GOOGLE_AUTH_URL}?${params.toString()}`,
      state
    };
  }

  /**
   * Verifies callback CSRF state, exchanges authorization code with PKCE verifier, and validates Google OIDC ID token claims.
   */
  static async verifyCallbackAndExtractProfile({ code, state }) {
    if (!this.isConfigured()) {
      throw createOAuthError('Autentikasi Google OAuth belum dikonfigurasi pada server.', {
        statusCode: 503,
        code: 'oauth_unconfigured'
      });
    }

    if (!code || typeof code !== 'string' || !code.trim()) {
      throw createOAuthError('Kode otorisasi Google tidak ditemukan.', {
        statusCode: 400,
        code: 'invalid_code'
      });
    }

    // Claim the one-time state before using its verifier to exchange the Google code.
    const claimedState = await stateStore.claim(state);
    if (!claimedState?.codeVerifier) {
      throw createOAuthError('Sesi otorisasi Google tidak valid atau telah kedaluwarsa.', {
        statusCode: 400,
        code: 'invalid_state'
      });
    }

    const { clientId, redirectUri } = readConfig();
    const client = getOAuthClient();
    const tokenResponse = await client.getToken({
      code: code.trim(),
      codeVerifier: claimedState.codeVerifier,
      redirect_uri: redirectUri
    });

    const idToken = tokenResponse?.tokens?.id_token;
    if (!idToken) {
      throw createOAuthError('Token identitas Google tidak diterima.', {
        statusCode: 400,
        code: 'oauth_failed'
      });
    }

    // Validate the returned identity token for this application.
    const ticket = await client.verifyIdToken({
      idToken,
      audience: clientId
    });
    const payload = ticket?.getPayload?.();
    const normalizedEmail = String(payload?.email || '').trim().toLowerCase();
    const providerAccountId = String(payload?.sub || '').trim();

    if (
      !payload ||
      !GOOGLE_ISSUERS.has(payload.iss) ||
      payload.aud !== clientId ||
      !providerAccountId ||
      !normalizedEmail
    ) {
      throw createOAuthError('Token identitas Google tidak valid.', {
        statusCode: 400,
        code: 'oauth_failed'
      });
    }

    if (payload.email_verified !== true || isGuestEmail(normalizedEmail)) {
      throw createOAuthError('Alamat email Google belum terverifikasi atau tidak diizinkan.', {
        statusCode: 400,
        code: 'unverified_email'
      });
    }

    const rawName = String(payload.name || normalizedEmail.split('@')[0]).replace(/[<>]/g, '').trim();
    const displayName = rawName || 'Audio Engineer';

    return {
      providerAccountId,
      email: normalizedEmail,
      name: displayName.slice(0, 255),
      emailVerified: true
    };
  }

  /**
   * Issues a single-use 2-minute opaque exchange code bound to a userId.
   */
  static async createExchangeCode({ userId }) {
    return exchangeStore.issue({ userId });
  }

  /**
   * Atomically claims and validates a 2-minute opaque exchange code.
   */
  static async consumeExchangeCode(rawCode) {
    return exchangeStore.claim(rawCode);
  }

  /**
   * Resolves, auto-links by verified email, or provisions a Google OAuth user atomically without mutating suspended accounts.
   */
  static async resolveOrProvisionGoogleUser(profile, db = prisma) {
    if (isGuestEmail(profile?.email)) {
      throw createOAuthError('Akun tamu tidak dapat diakses melalui Google OAuth', {
        statusCode: 403,
        code: 'oauth_guest_forbidden'
      });
    }
    const provider = 'google';
    /** Look up the user already associated with the Google identity. */
    const findLinkedAccount = () =>
      db.authAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider,
            providerAccountId: profile.providerAccountId
          }
        },
        include: {
          user: {
            include: { wallet: true }
          }
        }
      });

    const existingAuth = await findLinkedAccount();
    if (existingAuth?.user) {
      return {
        user: existingAuth.user,
        wallet: existingAuth.user.wallet,
        created: false,
        linked: false
      };
    }

    /** Resolve an existing account, link a verified email, or create a user in one transaction. */
    const runResolutionTransaction = () =>
      db.$transaction(async (tx) => {
        const existingUser = await tx.user.findUnique({
          where: { email: profile.email },
          include: { wallet: true }
        });

        if (existingUser) {
          if (existingUser.status === 'SUSPENDED') {
            return {
              user: existingUser,
              wallet: existingUser.wallet,
              created: false,
              linked: false
            };
          }

          await tx.authAccount.create({
            data: {
              userId: existingUser.id,
              provider,
              providerAccountId: profile.providerAccountId
            }
          });

          let finalUser = existingUser;
          if (!existingUser.emailVerifiedAt) {
            finalUser = await tx.user.update({
              where: { id: existingUser.id },
              data: { emailVerifiedAt: new Date() },
              include: { wallet: true }
            });
          }

          return {
            user: finalUser,
            wallet: finalUser.wallet ?? existingUser.wallet,
            created: false,
            linked: true
          };
        }

        // Create a new verified user and welcome grant within the account resolution transaction.
        const created = await createVerifiedUserWithWelcomeGrant(tx, {
          name: profile.name,
          email: profile.email,
          passwordHash: null,
          emailVerifiedAt: new Date(),
          authAccount: {
            provider,
            providerAccountId: profile.providerAccountId
          }
        });

        return {
          user: created.user,
          wallet: created.wallet,
          created: true,
          linked: false
        };
      });

    try {
      return await runResolutionTransaction();
    } catch (err) {
      if (err?.code === 'P2002') {
        const racedAuth = await findLinkedAccount();
        if (racedAuth?.user) {
          return {
            user: racedAuth.user,
            wallet: racedAuth.user.wallet,
            created: false,
            linked: false
          };
        }
        return runResolutionTransaction();
      }
      throw err;
    }
  }

  /**
   * Clears both OAuth state and exchange code stores (primarily for isolated test cleanup).
   */
  static async clearAll() {
    await stateStore.clear();
    await exchangeStore.clear();
  }

  /** Return the in-memory store sizes for cleanup and expiry checks. */
  static _getStoreStatsForTest() {
    return {
      stateMemorySize: stateStore.getMemorySize(),
      exchangeMemorySize: exchangeStore.getMemorySize()
    };
  }

  /** Replace the OAuth clock for tests. */
  static _setNowForTest(fn) {
    nowOverride = typeof fn === 'function' ? fn : null;
  }

  /** Replace the OAuth client factory for tests. */
  static _setOAuthClientForTest(factory) {
    oauthClientFactoryOverride = typeof factory === 'function' ? factory : null;
  }
}
