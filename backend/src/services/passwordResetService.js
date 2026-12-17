import crypto from 'crypto';
import redis, { isRedisReady } from '../config/redis.js';

/** Recognize test execution so reset data may use the in-memory test store. */
const isTestEnv = () => {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test')
  );
};

// In-memory fallback token store: tokenHash -> { userId, email, expiresAt }
const memoryResetTokens = new Map();
const redisBackedResetTokens = new Set();
const memoryForgotCooldowns = new Map();
const TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 1 hour validity
const FORGOT_COOLDOWN_MS = 60 * 1000; // 60 seconds silent email cooldown

/** Hash the reset token before saving or looking it up. */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class PasswordResetService {
  /**
   * Generates a temporary 1-hour reset token for the specified user,
   * storing the SHA-256 hash in DB/memory/cache conforming to security best practices.
   */
  static async createResetToken(user) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);
    const expiresAt = Date.now() + TOKEN_EXPIRY_MS;

    const payload = {
      userId: user.id,
      email: (user.email || '').toLowerCase().trim(),
      expiresAt
    };

    memoryResetTokens.set(tokenHash, payload);

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        await redis.set(
          `auth:reset:${tokenHash}`,
          JSON.stringify(payload),
          'EX',
          3600
        );
        redisBackedResetTokens.add(tokenHash);
      }
    } catch {
      // Redis fallback ignored
    }

    return { token: rawToken, expiresAt };
  }

  /**
   * Verifies if a reset token is valid and not expired by comparing SHA-256 hashes
   */
  static async verifyResetToken(token) {
    if (!token || typeof token !== 'string' || !token.trim()) return null;

    const tokenHash = hashToken(token.trim());
    const entry = memoryResetTokens.get(tokenHash);

    if (entry) {
      if (Date.now() > entry.expiresAt) {
        memoryResetTokens.delete(tokenHash);
        redisBackedResetTokens.delete(tokenHash);
        return null;
      }
      return entry;
    }

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const raw = await redis.get(`auth:reset:${tokenHash}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
            await redis.del(`auth:reset:${tokenHash}`);
            return null;
          }
          return parsed;
        }
      }
    } catch {
      // Redis fallback ignored
    }

    return null;
  }

  /**
   * Consumes and invalidates a reset token atomically upon password reset (Anti-replay)
   */
  static async consumeResetToken(token) {
    if (!token || typeof token !== 'string' || !token.trim()) return null;

    const tokenHash = hashToken(token.trim());
    // Claim the local copy synchronously so concurrent calls in this process
    // cannot both fall through to the in-memory token.
    const memoryEntry = memoryResetTokens.get(tokenHash);
    memoryResetTokens.delete(tokenHash);
    // Keep Redis-backed tokens separate from fallback tokens when claiming a reset.
    const wasRedisBacked = redisBackedResetTokens.delete(tokenHash);

    const memoryEntryIsValid = memoryEntry && !(Date.now() > memoryEntry.expiresAt);

    if (!isTestEnv()) {
      try {
        if (await isRedisReady()) {
          let raw;
          try {
            // Redis GETDEL makes the claim atomic across application processes.
            raw = await redis.getdel(`auth:reset:${tokenHash}`);
          } catch {
            // A Redis-backed token must fail closed if its atomic claim fails.
            return wasRedisBacked ? null : (memoryEntryIsValid ? memoryEntry : null);
          }

          if (!raw) {
            return wasRedisBacked ? null : (memoryEntryIsValid ? memoryEntry : null);
          }

          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return null;
          }

          if (parsed.expiresAt && Date.now() > parsed.expiresAt) return null;
          return parsed;
        }
      } catch {
        // Redis unavailable; use the locally claimed copy when one exists.
      }
    }

    // Tokens created while Redis was unavailable can use their local copy.
    // Redis-backed tokens fail closed if Redis cannot atomically claim them.
    return wasRedisBacked ? null : (memoryEntryIsValid ? memoryEntry : null);
  }

  /**
   * Claims a 60-second silent per-email cooldown for password reset emails.
   * Returns true if email dispatch may proceed, false if still within cooldown.
   */
  static async claimEmailCooldown(email, cooldownMs = FORGOT_COOLDOWN_MS) {
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalized) return false;
    const now = Date.now();
    const emailHash = hashToken(normalized);

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const ttlSec = Math.max(1, Math.ceil(cooldownMs / 1000));
        // Use an atomic set-if-absent so parallel requests cannot both reserve the cooldown.
        const ok = await redis.set(`auth:reset:cooldown:${emailHash}`, '1', 'EX', ttlSec, 'NX');
        return ok === 'OK';
      }
    } catch {
      // Fall back to in-memory cooldown tracking when Redis is unavailable
    }

    if (memoryForgotCooldowns.size >= 10_000) {
      for (const [k, exp] of memoryForgotCooldowns.entries()) {
        if (!exp || now >= exp) {
          memoryForgotCooldowns.delete(k);
        }
      }
    }

    const expiresAt = memoryForgotCooldowns.get(emailHash);
    if (expiresAt && now < expiresAt) {
      return false;
    }
    memoryForgotCooldowns.set(emailHash, now + cooldownMs);
    return true;
  }

  /** Allow a retry after the password recovery email could not be sent. */
  static async clearEmailCooldown(email) {
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalized) return;
    const emailHash = hashToken(normalized);
    memoryForgotCooldowns.delete(emailHash);
    try {
      if (!isTestEnv() && (await isRedisReady())) {
        await redis.del(`auth:reset:cooldown:${emailHash}`);
      }
    } catch {
      // Ignore Redis cleanup failures
    }
  }

  /**
   * Clears all tokens and cooldowns (useful for testing)
   */
  static clearAll() {
    memoryResetTokens.clear();
    redisBackedResetTokens.clear();
    memoryForgotCooldowns.clear();
  }
}

export default PasswordResetService;
