import crypto from 'crypto';
import redis, { isRedisReady } from '../config/redis.js';

const TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 60 minutes
const TOKEN_TTL_SEC = 3600;
const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const RESEND_COOLDOWN_SEC = 60;

const memoryPendingByHash = new Map(); // tokenHash -> payload
const memoryLatestHashByEmail = new Map(); // normalizedEmail -> tokenHash
const memoryCooldownUntilByEmail = new Map(); // normalizedEmail -> epochMs
const redisBackedHashes = new Set();

let nowOverride = null;

/** Read the current time using the clock supplied by the test when configured. */
function nowMs() {
  return typeof nowOverride === 'function' ? nowOverride() : Date.now();
}

/** Detect when verification state may use the in-memory test store. */
function isTestEnv() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.includes('--test')
  );
}

/** Hash the one-time verification token before looking up its record. */
function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

/** Normalize an email address for signup and cooldown lookups. */
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Create a rate-limit error with the remaining resend wait time. */
function createCooldownError(remainingSec) {
  const sec = Math.max(1, Math.ceil(remainingSec));
  const err = new Error(`Mohon tunggu ${sec} detik sebelum meminta email verifikasi ulang`);
  err.statusCode = 429;
  err.retryAfterSeconds = sec;
  err.retryAfterSec = sec;
  return err;
}

/** Reject a signup or resend while its email cooldown is active. */
async function assertNotInCooldown(normalizedEmail, currentNow) {
  try {
    if (!isTestEnv() && (await isRedisReady())) {
      // Use the same resend cooldown across API processes.
      const cooldownUntilRaw = await redis.get(`auth:verify-cooldown:${normalizedEmail}`);
      if (cooldownUntilRaw) {
        const cooldownUntil = Number(cooldownUntilRaw);
        if (Number.isFinite(cooldownUntil) && cooldownUntil > currentNow) {
          throw createCooldownError((cooldownUntil - currentNow) / 1000);
        }
      }
    }
  } catch (err) {
    if (err?.statusCode === 429) throw err;
  }

  const memCooldownUntil = memoryCooldownUntilByEmail.get(normalizedEmail);
  if (memCooldownUntil && memCooldownUntil > currentNow) {
    throw createCooldownError((memCooldownUntil - currentNow) / 1000);
  }
}

/** Store a pending signup under a new verification token and maintain the email index. */
async function storePendingPayload({ name, email, passwordHash }, { resetCooldown = true } = {}) {
  const normalizedEmail = normalizeEmail(email);
  const currentNow = nowMs();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expiresAt = currentNow + TOKEN_EXPIRY_MS;

  const previousHash = memoryLatestHashByEmail.get(normalizedEmail);
  if (previousHash) {
    memoryPendingByHash.delete(previousHash);
    redisBackedHashes.delete(previousHash);
  }

  const payload = {
    name,
    email: normalizedEmail,
    passwordHash,
    createdAt: currentNow,
    expiresAt
  };

  memoryPendingByHash.set(tokenHash, payload);
  memoryLatestHashByEmail.set(normalizedEmail, tokenHash);
  if (resetCooldown) {
    memoryCooldownUntilByEmail.set(normalizedEmail, currentNow + RESEND_COOLDOWN_MS);
  }

  try {
    if (!isTestEnv() && (await isRedisReady())) {
      // Remove the previous token so only the latest email link remains usable.
      const oldRedisHash = await redis.get(`auth:verify-latest:${normalizedEmail}`);
      if (oldRedisHash) {
        await redis.del(`auth:verify:${oldRedisHash}`);
      }
      await redis.set(`auth:verify:${tokenHash}`, JSON.stringify(payload), 'EX', TOKEN_TTL_SEC);
      await redis.set(`auth:verify-latest:${normalizedEmail}`, tokenHash, 'EX', TOKEN_TTL_SEC);
      if (resetCooldown) {
        await redis.set(
          `auth:verify-cooldown:${normalizedEmail}`,
          String(currentNow + RESEND_COOLDOWN_MS),
          'EX',
          RESEND_COOLDOWN_SEC
        );
      }
      redisBackedHashes.add(tokenHash);
    }
  } catch {
    // Redis fallback handled by in-memory map
  }

  return { token: rawToken, expiresAt };
}

export class EmailVerificationService {
  /** Create a pending signup and issue its verification token. */
  static async createPendingSignup({ name, email, passwordHash }) {
    const normalizedEmail = normalizeEmail(email);
    await assertNotInCooldown(normalizedEmail, nowMs());
    return storePendingPayload({ name, email: normalizedEmail, passwordHash }, { resetCooldown: true });
  }

  /** Clear the pending signup after verification email delivery fails. */
  static async rollbackPendingSignup(email) {
    const normalizedEmail = normalizeEmail(email);
    const existingHash = memoryLatestHashByEmail.get(normalizedEmail);
    if (existingHash) {
      memoryPendingByHash.delete(existingHash);
      redisBackedHashes.delete(existingHash);
    }
    memoryLatestHashByEmail.delete(normalizedEmail);
    memoryCooldownUntilByEmail.delete(normalizedEmail);

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const redisHash = await redis.get(`auth:verify-latest:${normalizedEmail}`);
        if (redisHash) {
          await redis.del(`auth:verify:${redisHash}`);
        }
        await redis.del(`auth:verify-latest:${normalizedEmail}`);
        await redis.del(`auth:verify-cooldown:${normalizedEmail}`);
      }
    } catch {
      // Ignore Redis rollback error
    }
  }

  /** Replace the old verification token for a pending signup. */
  static async rotateVerificationToken(email) {
    const normalizedEmail = normalizeEmail(email);
    const currentNow = nowMs();

    await assertNotInCooldown(normalizedEmail, currentNow);

    let existing = null;
    const latestHash = memoryLatestHashByEmail.get(normalizedEmail);
    if (latestHash) {
      const candidate = memoryPendingByHash.get(latestHash);
      if (candidate && currentNow <= candidate.expiresAt) {
        existing = candidate;
      } else {
        memoryPendingByHash.delete(latestHash);
        memoryLatestHashByEmail.delete(normalizedEmail);
      }
    }

    if (!existing) {
      try {
        if (!isTestEnv() && (await isRedisReady())) {
          const redisHash = await redis.get(`auth:verify-latest:${normalizedEmail}`);
          if (redisHash) {
            const raw = await redis.get(`auth:verify:${redisHash}`);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed.expiresAt && currentNow <= parsed.expiresAt) {
                existing = parsed;
              }
            }
          }
        }
      } catch {
        // Ignore Redis error
      }
    }

    if (!existing) {
      return null;
    }

    const rotated = await storePendingPayload(
      {
        name: existing.name,
        email: existing.email,
        passwordHash: existing.passwordHash
      },
      { resetCooldown: true }
    );
    return {
      ...rotated,
      name: existing.name
    };
  }

  /** Claim a valid verification token once and return its pending signup. */
  static async consumeVerificationToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.trim()) {
      return null;
    }

    const currentNow = nowMs();
    const tokenHash = hashToken(rawToken.trim());

    const memoryEntry = memoryPendingByHash.get(tokenHash);
    memoryPendingByHash.delete(tokenHash);
    // Remember where the token was issued so a Redis failure cannot make it valid twice.
    const wasRedisBacked = redisBackedHashes.delete(tokenHash);

    if (memoryEntry) {
      const latestForEmail = memoryLatestHashByEmail.get(memoryEntry.email);
      if (latestForEmail === tokenHash) {
        memoryLatestHashByEmail.delete(memoryEntry.email);
        memoryCooldownUntilByEmail.delete(memoryEntry.email);
      }
    }

    const memoryEntryValid = Boolean(memoryEntry && currentNow <= memoryEntry.expiresAt);

    if (!isTestEnv()) {
      try {
        if (await isRedisReady()) {
          let raw;
          try {
            raw = await redis.getdel(`auth:verify:${tokenHash}`);
          } catch {
            return wasRedisBacked ? null : (memoryEntryValid ? memoryEntry : null);
          }

          if (!raw) {
            return wasRedisBacked ? null : (memoryEntryValid ? memoryEntry : null);
          }

          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return null;
          }

          if (!parsed || (parsed.expiresAt && currentNow > parsed.expiresAt)) {
            return null;
          }

          if (parsed.email) {
            const normalized = normalizeEmail(parsed.email);
            await redis.del(`auth:verify-latest:${normalized}`).catch(() => {});
            await redis.del(`auth:verify-cooldown:${normalized}`).catch(() => {});
          }

          return parsed;
        }
      } catch {
        // Fallback below if Redis check fails
      }
    }

    return memoryEntryValid ? memoryEntry : null;
  }

  /** Remove verification state used by tests. */
  static async clearAll() {
    memoryPendingByHash.clear();
    memoryLatestHashByEmail.clear();
    memoryCooldownUntilByEmail.clear();
    redisBackedHashes.clear();

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const patterns = ['auth:verify:*', 'auth:verify-latest:*', 'auth:verify-cooldown:*'];
        for (const pattern of patterns) {
          const keys = await redis.keys(pattern);
          if (keys.length > 0) {
            await redis.del(...keys);
          }
        }
      }
    } catch {
      // Ignore cleanup error
    }
  }

  /** Replace the verification clock so tests can control expiration. */
  static _setNowForTest(fn) {
    nowOverride = typeof fn === 'function' ? fn : null;
  }
}
