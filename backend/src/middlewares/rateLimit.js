import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import redis, { isRedisReady } from '../config/redis.js';
import { TurnstileService } from '../services/turnstileService.js';

const registeredStores = new Set();

function isTestRuntime() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => typeof arg === 'string' && arg.includes('test'))
  );
}

class HybridRedisMemoryStore {
  constructor(prefix) {
    this.prefix = prefix;
    this.windowMs = 15 * 60 * 1000;
    this.memoryHits = new Map();
    registeredStores.add(this);
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const namespacedKey = `${this.prefix}${key}`;
    const now = Date.now();

    try {
      if (!isTestRuntime() && (await isRedisReady())) {
        const totalHits = await redis.incr(namespacedKey);
        if (totalHits === 1) {
          await redis.pexpire(namespacedKey, this.windowMs);
        }
        const ttlMs = await redis.pttl(namespacedKey);
        const resetTime = new Date(now + (ttlMs > 0 ? ttlMs : this.windowMs));
        return { totalHits, resetTime };
      }
    } catch {
      // Fallback to bounded in-memory counter when Redis is unavailable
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

  async decrement(key) {
    const namespacedKey = `${this.prefix}${key}`;
    const existing = this.memoryHits.get(namespacedKey);
    if (existing && existing.count > 0) {
      existing.count -= 1;
    }
    try {
      if (!isTestRuntime() && (await isRedisReady())) {
        await redis.decr(namespacedKey);
      }
    } catch {
      // Ignore Redis errors
    }
  }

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

  resetAll() {
    this.memoryHits.clear();
  }
}

export function clearAllRateLimitStores() {
  for (const store of registeredStores) {
    store.resetAll();
  }
}

export function createRateLimiter({ windowMs, max, prefix, message }) {
  const store = new HybridRedisMemoryStore(prefix);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: true,
    store,
    keyGenerator: (req) => {
      const rawIp = TurnstileService.extractClientIp(req) || req.ip || '127.0.0.1';
      return ipKeyGenerator(rawIp);
    },
    skip: () => isTestRuntime() && process.env.ENABLE_RATE_LIMIT_IN_TESTS !== '1',
    handler: (req, res) => {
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
  message: 'Terlalu banyak permintaan dari IP Anda. Silakan coba beberapa saat lagi.'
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
