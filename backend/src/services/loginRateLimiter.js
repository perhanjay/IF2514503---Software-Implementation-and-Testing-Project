import redis, { isRedisReady } from '../config/redis.js';

/** Detect when the login limiter can use its in-memory test state. */
const isTestEnv = () => {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test')
  );
};

// In-memory fallback map: compositeKey (normalizedEmail or normalizedEmail|ip) -> { count, lockedUntil, lastAttemptAt }
const memoryAttempts = new Map();

const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes (900,000 ms)
const LOCK_DURATION_SEC = 900;
const MAX_FAILED_ATTEMPTS = 5;

export class LoginRateLimiter {
  /** Normalize an email address so login attempts share the same counter. */
  static normalizeEmail(email) {
    return (email || '').toLowerCase().trim();
  }

  /** Build the counter key for one email and client IP. */
  static buildKey(email, clientIp = null) {
    const normalizedEmail = this.normalizeEmail(email);
    if (!normalizedEmail) return '';
    const normalizedIp = typeof clientIp === 'string' ? clientIp.trim() : '';
    return normalizedIp ? `${normalizedEmail}|${normalizedIp}` : normalizedEmail;
  }

  /**
   * Check if the (email, clientIp) pair is currently locked out due to brute-force protection.
   * When clientIp is omitted, checks both unscoped key and any per-IP locks for that email.
   */
  static async isLocked(email, clientIp = null) {
    const normalizedEmail = this.normalizeEmail(email);
    if (!normalizedEmail) return false;

    const key = this.buildKey(normalizedEmail, clientIp);
    const hasIpScope = typeof clientIp === 'string' && clientIp.trim().length > 0;
    const now = Date.now();

    const mem = memoryAttempts.get(key);
    if (mem && mem.lockedUntil) {
      if (now < mem.lockedUntil) {
        return true;
      }
      memoryAttempts.delete(key);
    }

    if (!hasIpScope) {
      const prefix = `${normalizedEmail}|`;
      for (const [entryKey, entry] of memoryAttempts.entries()) {
        if (entryKey.startsWith(prefix) && entry?.lockedUntil) {
          if (now < entry.lockedUntil) {
            return true;
          }
          memoryAttempts.delete(entryKey);
        }
      }
    }

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const locked = await redis.get(`login:lock:${key}`);
        if (locked) return true;
        if (!hasIpScope && typeof redis.keys === 'function') {
          const scopedPrefix = `login:lock:${normalizedEmail}|`;
          const matchingKeys = await redis.keys(`${scopedPrefix}*`);
          if (Array.isArray(matchingKeys) && matchingKeys.some((k) => k.startsWith(scopedPrefix))) {
            return true;
          }
        }
      }
    } catch {
      // Redis fallback ignored
    }

    return false;
  }

  /**
   * Record a failed login attempt for the given (email, clientIp).
   * If attempts reach 5, locks that (email, clientIp) scope for 15 minutes.
   */
  static async recordFailedAttempt(email, clientIp = null) {
    const key = this.buildKey(email, clientIp);
    if (!key) return { count: 0, isLocked: false };

    const now = Date.now();
    const mem = memoryAttempts.get(key) || { count: 0, lockedUntil: null, lastAttemptAt: now };

    if (!mem.lockedUntil && mem.lastAttemptAt && (now - mem.lastAttemptAt > LOCK_DURATION_MS)) {
      mem.count = 0;
    }

    mem.count += 1;
    mem.lastAttemptAt = now;

    if (mem.count >= MAX_FAILED_ATTEMPTS) {
      mem.lockedUntil = now + LOCK_DURATION_MS;
    }
    memoryAttempts.set(key, mem);

    let effectiveCount = mem.count;
    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const attemptsKey = `login:attempts:${key}`;
        const attempts = await redis.incr(attemptsKey);
        if (attempts === 1) {
          await redis.expire(attemptsKey, LOCK_DURATION_SEC);
        } else {
          try {
            const ttl = await redis.ttl(attemptsKey);
            if (ttl < 0) {
              await redis.expire(attemptsKey, LOCK_DURATION_SEC);
            }
          } catch {
            // Ignore ttl probe errors so lock enforcement below still proceeds
          }
        }
        effectiveCount = Math.max(effectiveCount, Number(attempts) || 0);
        if (attempts >= MAX_FAILED_ATTEMPTS) {
          await redis.set(`login:lock:${key}`, '1', 'EX', LOCK_DURATION_SEC);
        }
      }
    } catch {
      // Redis fallback ignored
    }

    if (effectiveCount >= MAX_FAILED_ATTEMPTS) {
      mem.lockedUntil = mem.lockedUntil || (now + LOCK_DURATION_MS);
    }

    return {
      count: effectiveCount,
      isLocked: effectiveCount >= MAX_FAILED_ATTEMPTS
    };
  }

  /**
   * Reset the failed attempt counter when a login succeeds.
   */
  static async resetAttempts(email, clientIp = null) {
    const normalizedEmail = this.normalizeEmail(email);
    if (!normalizedEmail) return;

    const key = this.buildKey(normalizedEmail, clientIp);
    const hasIpScope = typeof clientIp === 'string' && clientIp.trim().length > 0;

    memoryAttempts.delete(key);
    if (!hasIpScope) {
      const prefix = `${normalizedEmail}|`;
      for (const entryKey of memoryAttempts.keys()) {
        if (entryKey.startsWith(prefix)) {
          memoryAttempts.delete(entryKey);
        }
      }
    }

    try {
      if (!isTestEnv() && (await isRedisReady())) {
        await redis.del(`login:attempts:${key}`);
        await redis.del(`login:lock:${key}`);
        if (!hasIpScope && typeof redis.keys === 'function') {
          const scopedAttemptsPrefix = `login:attempts:${normalizedEmail}|`;
          const scopedLockPrefix = `login:lock:${normalizedEmail}|`;
          const extraKeys = [
            ...(await redis.keys(`${scopedAttemptsPrefix}*`)),
            ...(await redis.keys(`${scopedLockPrefix}*`))
          ].filter((k) => k.startsWith(scopedAttemptsPrefix) || k.startsWith(scopedLockPrefix));
          if (extraKeys.length > 0) {
            await redis.del(...extraKeys);
          }
        }
      }
    } catch {
      // Redis fallback ignored
    }
  }

  /**
   * Clear all records (useful for testing cleanup)
   */
  static async clearAll() {
    memoryAttempts.clear();
    try {
      if (!isTestEnv() && (await isRedisReady())) {
        const keys = await redis.keys('login:*');
        if (keys && keys.length > 0) {
          await redis.del(...keys);
        }
      }
    } catch {
      // Redis fallback ignored
    }
  }
}

export default LoginRateLimiter;
