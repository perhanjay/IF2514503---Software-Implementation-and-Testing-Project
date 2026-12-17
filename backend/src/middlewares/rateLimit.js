import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import redis, { isRedisReady } from '../config/redis.js';
import { resolveClientIp } from '../utils/clientIp.js';

const registeredStores = new Set();
const MAX_MEMORY_RATE_LIMIT_ENTRIES = 10_000;

const ATOMIC_INCR_WITH_PEXPIRE_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return {current, tonumber(ARGV[1])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

/** Detect the test runner so tests can choose the local rate-limit store. */
function isTestRuntime() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test')
  );
}

class HybridRedisMemoryStore {
  /** Set up the local counters and the Redis key prefix for a limiter. */
  constructor(prefix) {
    this.prefix = prefix;
    this.windowMs = 15 * 60 * 1000;
    this.memoryHits = new Map();
    registeredStores.add(this);
  }

  /** Apply the request window supplied by the rate-limit middleware. */
  init(options) {
    this.windowMs = options.windowMs;
  }

  /** Remove local request counters whose time window has ended. */
  pruneExpired(now = Date.now()) {
    for (const [entryKey, entry] of this.memoryHits.entries()) {
      if (!entry || entry.resetAt <= now) {
        this.memoryHits.delete(entryKey);
      }
    }
  }

  /** Count a request in Redis or use the local counter when Redis is unavailable. */
  async increment(key) {
    const namespacedKey = `${this.prefix}${key}`;
    const now = Date.now();

    try {
      if (!isTestRuntime() && (await isRedisReady())) {
        if (typeof redis.eval === 'function') {
          // Increment the counter and set its expiration in one Redis operation.
          const result = await redis.eval(ATOMIC_INCR_WITH_PEXPIRE_LUA, 1, namespacedKey, String(this.windowMs));
          const totalHits = Number(result?.[0] ?? 1);
          const ttlMs = Number(result?.[1] ?? this.windowMs);
          return {
            totalHits,
            resetTime: new Date(now + (ttlMs > 0 ? ttlMs : this.windowMs))
          };
        }

        const totalHits = await redis.incr(namespacedKey);
        if (totalHits === 1) {
          await redis.pexpire(namespacedKey, this.windowMs);
        }
        let ttlMs = await redis.pttl(namespacedKey);
        if (ttlMs < 0) {
          await redis.pexpire(namespacedKey, this.windowMs);
          ttlMs = this.windowMs;
        }
        return { totalHits, resetTime: new Date(now + (ttlMs > 0 ? ttlMs : this.windowMs)) };
      }
    } catch {
      // Fallback to bounded in-memory counter when Redis is unavailable
    }

    if (this.memoryHits.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
      this.pruneExpired(now);
    }

    const existing = this.memoryHits.get(namespacedKey);
    if (!existing || existing.resetAt <= now) {
      const entry = { count: 1, resetAt: now + this.windowMs };
      this.memoryHits.set(namespacedKey, entry);
      return { totalHits: 1, resetTime: new Date(entry.resetAt) };
    }

    existing.count += 1;
    return { totalHits: existing.count, resetTime: new Date(existing.resetAt) };
  }

  /** Undo a counted request in the available rate-limit store. */
  async decrement(key) {
    const namespacedKey = `${this.prefix}${key}`;
    const existing = this.memoryHits.get(namespacedKey);
    if (existing && existing.count > 0) {
      existing.count -= 1;
    }
    try {
      if (!isTestRuntime() && (await isRedisReady())) {
        const val = await redis.get(namespacedKey);
        if (val !== null && Number(val) > 0) {
          await redis.decr(namespacedKey);
        }
      }
    } catch {
      // Ignore Redis errors
    }
  }

  /** Clear the local and Redis counters for a single client key. */
  async resetKey(key) {
    const namespacedKey = `${this.prefix}${key}`;
    this.memoryHits.delete(namespacedKey);
    try {
      if (!isTestRuntime() && (await isRedisReady())) {
        await redis.del(namespacedKey);
      }
    } catch {
      // Ignore Redis errors
    }
  }

  /** Clear every local counter in this rate-limit store. */
  resetAll() {
    this.memoryHits.clear();
  }
}

/** Reset the local counters of the registered rate-limit stores. */
export function clearAllRateLimitStores() {
  for (const store of registeredStores) {
    store.resetAll();
  }
}

/** Identify the Workbench and payment status reads that use a separate polling limit. */
export function isStatusPollingRequest(req) {
  if (req?.method !== 'GET') return false;
  const pathStr = req.path || '';
  return (
    /^\/workbench\/jobs\/[^/]+$/.test(pathStr) ||
    /^\/payments\/orders\/[^/]+\/status$/.test(pathStr)
  );
}

/** Build an Express limiter with shared counter storage and a JSON error response. */
export function createRateLimiter({ windowMs, max, prefix, message, skipFn = null }) {
  const store = new HybridRedisMemoryStore(prefix);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: true,
    store,
    /** Build the rate-limit key from the request's resolved client IP. */
    keyGenerator: (req) => ipKeyGenerator(resolveClientIp(req)),
    /** Decide whether this request should bypass the current limiter. */
    skip: (req) => {
      if (isTestRuntime() && process.env.ENABLE_RATE_LIMIT_IN_TESTS !== '1') {
        return true;
      }
      return typeof skipFn === 'function' ? Boolean(skipFn(req)) : false;
    },
    /** Respond when the number of requests exceeds the configured window. */
    handler: (req, res) => {
      // Report the remaining window so callers know when to retry.
      const retryAfterSec = req.rateLimit?.resetTime
        ? Math.max(1, Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 1000))
        : Math.ceil(windowMs / 1000);
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message,
        retryAfterSeconds: retryAfterSec
      });
    }
  });
}

export const globalApiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  prefix: 'rl:global:',
  message: 'Terlalu banyak permintaan dari IP Anda. Silakan coba beberapa saat lagi.',
  skipFn: isStatusPollingRequest
});

export const statusPollingLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 1800,
  prefix: 'rl:polling:',
  message: 'Terlalu banyak permintaan pemeriksaan status. Silakan tunggu beberapa detik.'
});

export const authLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  prefix: 'rl:auth:login:',
  message: 'Terlalu banyak percobaan login dari IP Anda. Silakan coba lagi nanti.'
});

export const authRegisterLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  prefix: 'rl:auth:register:',
  message: 'Terlalu banyak percobaan pendaftaran dari IP Anda. Silakan coba lagi nanti.'
});

export const authForgotPasswordLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  prefix: 'rl:auth:forgot:',
  message: 'Terlalu banyak permintaan pemulihan kata sandi dari IP Anda. Silakan coba lagi dalam 15 menit.'
});

export const authResendVerificationLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  prefix: 'rl:auth:resend:',
  message: 'Terlalu banyak permintaan kirim ulang verifikasi dari IP Anda. Silakan coba lagi nanti.'
});

export const authResetPasswordLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  prefix: 'rl:auth:reset:',
  message: 'Terlalu banyak percobaan reset kata sandi dari IP Anda. Silakan coba lagi nanti.'
});

export const authGuestSessionLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  prefix: 'rl:auth:guest:',
  message: 'Terlalu banyak pembuatan sesi tamu dari IP Anda. Silakan daftar atau coba lagi nanti.'
});
