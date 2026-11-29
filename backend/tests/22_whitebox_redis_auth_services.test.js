import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import redis from '../src/config/redis.js'
import { LoginRateLimiter } from '../src/services/loginRateLimiter.js'
import { PasswordResetService } from '../src/services/passwordResetService.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'
import { createRateLimiter, clearAllRateLimitStores } from '../src/middlewares/rateLimit.js'

async function withRedisStubs(stubs, callback, { status = 'ready', nodeEnv = 'production', argv } = {}) {
  const originals = Object.entries(stubs).map(([name, implementation]) => {
    const original = redis[name]
    redis[name] = implementation
    return () => { redis[name] = original }
  })
  const originalEnv = process.env.NODE_ENV
  const originalArgv = process.argv
  const statusDescriptor = Object.getOwnPropertyDescriptor(redis, 'status')
  process.env.NODE_ENV = nodeEnv
  if (nodeEnv === null) delete process.env.NODE_ENV
  else process.env.NODE_ENV = nodeEnv
  process.argv = argv ?? originalArgv.filter((arg) => !arg.toLowerCase().includes('test'))
  redis.status = status
  try {
    return await callback()
  } finally {
    originals.reverse().forEach((restore) => restore())
    Object.defineProperty(redis, 'status', statusDescriptor)
    process.argv = originalArgv
    if (originalEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = originalEnv
  }
}

describe('Redis-backed authentication service branches', () => {
  it('uses Redis lock reads, attempt expiry, lock creation, reset, and cleanup paths', async () => {
    const values = new Map()
    const calls = { gets: [], expires: [], sets: [], deletes: [] }
    let attempts = 0
    await LoginRateLimiter.clearAll()
    try {
      await withRedisStubs({
        get: async (key) => (calls.gets.push(key), values.get(key) ?? null),
        incr: async (key) => {
          attempts++
          values.set(key, String(attempts))
          return attempts
        },
        expire: async (...args) => { calls.expires.push(args) },
        set: async (...args) => { calls.sets.push(args); values.set(args[0], args[1]) },
        del: async (...keys) => { calls.deletes.push(keys); keys.forEach((key) => values.delete(key)) },
        keys: async () => [...values.keys()],
      }, async () => {
        values.set('login:lock:redis-only@example.com', '1')
        assert.equal(await LoginRateLimiter.isLocked('Case@Example.com'), false)
        assert.equal(await LoginRateLimiter.isLocked('redis-only@example.com'), true)
        assert.deepEqual(calls.gets, ['login:lock:case@example.com', 'login:lock:redis-only@example.com'])

        for (let i = 0; i < 5; i++) await LoginRateLimiter.recordFailedAttempt('Case@Example.com')
        assert.deepEqual(calls.expires, [['login:attempts:case@example.com', 900]])
        assert.deepEqual(calls.sets, [['login:lock:case@example.com', '1', 'EX', 900]])
        assert.equal(await LoginRateLimiter.isLocked('case@example.com'), true)

        await LoginRateLimiter.resetAttempts('Case@Example.com')
        assert.deepEqual(calls.deletes.at(-2), ['login:attempts:case@example.com'])
        assert.deepEqual(calls.deletes.at(-1), ['login:lock:case@example.com'])
        values.set('login:orphaned-key', '1')
        await LoginRateLimiter.clearAll()
        assert.deepEqual(calls.deletes.at(-1), ['login:lock:redis-only@example.com', 'login:orphaned-key'])
      })
    } finally {
      await LoginRateLimiter.clearAll()
    }
  })

  it('stores, loads, expires, consumes, and rejects malformed Redis reset tokens', async () => {
    const values = new Map()
    const calls = { sets: [], gets: [], getdels: [], deletes: [] }
    await PasswordResetService.clearAll()
    await withRedisStubs({
      set: async (...args) => { calls.sets.push(args); values.set(args[0], args[1]) },
      get: async (key) => (calls.gets.push(key), values.get(key) ?? null),
      getdel: async (key) => {
        calls.getdels.push(key)
        const value = values.get(key) ?? null
        values.delete(key)
        return value
      },
      del: async (key) => { calls.deletes.push(key); values.delete(key) },
    }, async () => {
      const { token, expiresAt } = await PasswordResetService.createResetToken({ id: 'user-7', email: ' User@Example.com ' })
      assert.equal(calls.sets.length, 1)
      assert.equal(calls.sets[0][0], `auth:reset:${crypto.createHash('sha256').update(token).digest('hex')}`)
      assert.equal(calls.sets[0][1].includes(token), false, 'raw reset token must not be stored in Redis')
      assert.equal(calls.sets[0][2], 'EX')
      assert.equal(calls.sets[0][3], 3600)
      const createdPayload = JSON.parse(calls.sets[0][1])
      assert.deepEqual(createdPayload, { userId: 'user-7', email: 'user@example.com', expiresAt })

      await PasswordResetService.clearAll()
      const loaded = await PasswordResetService.verifyResetToken(token)
      assert.deepEqual(loaded, createdPayload)
      assert.equal(calls.gets.length, 1)

      const digest = (value) => crypto.createHash('sha256').update(value).digest('hex')
      const expiredKey = `auth:reset:${digest('expired-token')}`
      values.set(expiredKey, JSON.stringify({ userId: 'user-8', expiresAt: Date.now() - 1 }))
      assert.equal(await PasswordResetService.verifyResetToken('expired-token'), null)
      values.set(`auth:reset:${digest('legacy-token')}`, JSON.stringify({ userId: 'user-9' }))
      assert.deepEqual(await PasswordResetService.verifyResetToken('legacy-token'), { userId: 'user-9' })
      assert.equal(await PasswordResetService.consumeResetToken('missing-token'), null)

      const consumed = await PasswordResetService.consumeResetToken(token)
      assert.deepEqual(consumed, createdPayload)
      assert.equal(calls.getdels.includes(calls.sets[0][0]), true)
      assert.equal(await PasswordResetService.consumeResetToken(token), null, 'a consumed token cannot be replayed')

      values.set(`auth:reset:${digest('bad-json-token')}`, '{')
      assert.equal(await PasswordResetService.verifyResetToken('bad-json-token'), null)
      assert.equal(await PasswordResetService.consumeResetToken('bad-json-token'), null)
      assert.equal(values.has(`auth:reset:${digest('bad-json-token')}`), false, 'atomic consume removes malformed Redis data while rejecting it')
      assert.equal(await PasswordResetService.verifyResetToken('  '), null)
    })
    await PasswordResetService.clearAll()
  })

  it('allows only one concurrent consumer to claim a reset token', async () => {
    await PasswordResetService.clearAll()
    try {
      const { token } = await PasswordResetService.createResetToken({ id: 'concurrent-user', email: 'concurrent@example.com' })
      const results = await Promise.all([
        PasswordResetService.consumeResetToken(token),
        PasswordResetService.consumeResetToken(token),
      ])
      assert.equal(results.filter(Boolean).length, 1, 'a reset token must be consumed by at most one concurrent request')
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('keeps reset tokens usable once when Redis is unavailable without attempting Redis commands', async () => {
    const calls = []
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        set: async (...args) => calls.push(['set', ...args]),
        get: async (...args) => (calls.push(['get', ...args]), null),
        del: async (...args) => calls.push(['del', ...args]),
      }, async () => {
        const created = await PasswordResetService.createResetToken({ id: 'offline-user', email: 'offline@example.com' })
        const verified = await PasswordResetService.verifyResetToken(created.token)
        assert.equal(verified.userId, 'offline-user')
        assert.equal(verified.email, 'offline@example.com')

        const consumed = await PasswordResetService.consumeResetToken(created.token)
        assert.equal(consumed.userId, 'offline-user')
        assert.equal(await PasswordResetService.verifyResetToken(created.token), null)
        assert.equal(await PasswordResetService.consumeResetToken(created.token), null)
        assert.deepEqual(calls, [], 'the service should use memory without issuing Redis commands')
      }, { status: 'end' })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('uses only the in-memory store in test mode and rejects a replay after consumption', async () => {
    const calls = []
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        set: async (...args) => calls.push(['set', ...args]),
        get: async (...args) => (calls.push(['get', ...args]), null),
        del: async (...args) => calls.push(['del', ...args]),
      }, async () => {
        const created = await PasswordResetService.createResetToken({ id: 'test-mode-user', email: 'test@example.com' })
        assert.equal((await PasswordResetService.verifyResetToken(created.token)).userId, 'test-mode-user')
        assert.equal((await PasswordResetService.consumeResetToken(created.token)).userId, 'test-mode-user')
        assert.equal(await PasswordResetService.verifyResetToken(created.token), null)
        assert.equal(await PasswordResetService.consumeResetToken(created.token), null)
        assert.deepEqual(calls, [], 'test mode should never contact Redis for reset-token operations')
      }, { status: 'ready', nodeEnv: 'test', argv: process.argv })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('detects test mode from argv when NODE_ENV is unset and avoids Redis', async () => {
    const calls = []
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        set: async (...args) => calls.push(['set', ...args]),
        get: async (...args) => (calls.push(['get', ...args]), null),
        del: async (...args) => calls.push(['del', ...args]),
      }, async () => {
        const created = await PasswordResetService.createResetToken({ id: 'argv-test-user', email: 'argv@example.com' })
        assert.equal((await PasswordResetService.verifyResetToken(created.token)).userId, 'argv-test-user')
        assert.equal((await PasswordResetService.consumeResetToken(created.token)).userId, 'argv-test-user')
        assert.deepEqual(calls, [])
      }, { status: 'ready', nodeEnv: null, argv: [process.execPath, '--test', 'password-reset-tests'] })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('rejects missing, non-string, and blank reset tokens before touching Redis', async () => {
    const calls = []
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        get: async (...args) => (calls.push(['get', ...args]), null),
        del: async (...args) => calls.push(['del', ...args]),
      }, async () => {
        for (const invalid of [undefined, null, 42, '', '   ']) {
          assert.equal(await PasswordResetService.verifyResetToken(invalid), null)
          assert.equal(await PasswordResetService.consumeResetToken(invalid), null)
        }
        assert.deepEqual(calls, [], 'invalid tokens must be rejected before Redis access')
      })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('applies the selected 60-minute expiry boundary consistently to Redis tokens', async (t) => {
    const values = new Map()
    const deletes = []
    let now = 1_900_000_000_000
    t.mock.method(Date, 'now', () => now)
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        set: async (key, value) => values.set(key, value),
        get: async (key) => values.get(key) ?? null,
        del: async (key) => { deletes.push(key); values.delete(key) },
      }, async () => {
        const created = await PasswordResetService.createResetToken({ id: 'redis-boundary-user', email: 'boundary@example.com' })
        const payload = JSON.parse([...values.values()][0])
        await PasswordResetService.clearAll()

        now = created.expiresAt
        assert.deepEqual(await PasswordResetService.verifyResetToken(created.token), payload)
        now += 1
        assert.equal(await PasswordResetService.verifyResetToken(created.token), null)
        assert.equal(deletes.length, 1, 'expired Redis token should be deleted')
      })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('covers blank identities and expired in-memory limiter/reset-token state', async () => {
    const originalNow = Date.now
    await LoginRateLimiter.clearAll()
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        get: async () => null,
        incr: async () => 1,
        expire: async () => undefined,
        set: async () => undefined,
      }, async () => {
        assert.equal(await LoginRateLimiter.isLocked('  '), false)
        assert.deepEqual(await LoginRateLimiter.recordFailedAttempt(''), { count: 0, isLocked: false })
        assert.equal(await LoginRateLimiter.resetAttempts('  '), undefined)

        let now = 10_000
        Date.now = () => now
        for (let index = 0; index < 5; index++) await LoginRateLimiter.recordFailedAttempt('expired-lock@example.com')
        now += 900_001
        assert.equal(await LoginRateLimiter.isLocked('expired-lock@example.com'), false)

        now = 20_000
        assert.equal((await LoginRateLimiter.recordFailedAttempt('rolling@example.com')).count, 1)
        now += 900_001
        assert.equal((await LoginRateLimiter.recordFailedAttempt('rolling@example.com')).count, 1)

        const { token, expiresAt } = await PasswordResetService.createResetToken({ id: 'user-exp', email: 'exp@example.com' })
        Date.now = () => expiresAt + 1
        assert.equal(await PasswordResetService.verifyResetToken(token), null)
      })
    } finally {
      Date.now = originalNow
      await LoginRateLimiter.clearAll()
      await PasswordResetService.clearAll()
    }
  })

  it('falls back safely when Redis operations throw', async () => {
    await LoginRateLimiter.clearAll()
    await PasswordResetService.clearAll()
    await withRedisStubs({
      get: async () => { throw new Error('redis read failed') },
      getdel: async () => { throw new Error('redis atomic consume failed') },
      incr: async () => { throw new Error('redis increment failed') },
      expire: async () => { throw new Error('redis expiry failed') },
      set: async () => { throw new Error('redis write failed') },
      del: async () => { throw new Error('redis delete failed') },
      keys: async () => { throw new Error('redis key scan failed') },
    }, async () => {
      assert.equal(await LoginRateLimiter.isLocked('redis-fallback@example.com'), false)
      assert.equal((await LoginRateLimiter.recordFailedAttempt('redis-fallback@example.com')).count, 1)
      await LoginRateLimiter.resetAttempts('redis-fallback@example.com')
      await LoginRateLimiter.clearAll()

      const { token } = await PasswordResetService.createResetToken({ id: 'user-fallback', email: 'fallback@example.com' })
      await PasswordResetService.clearAll()
      assert.equal(await PasswordResetService.verifyResetToken(token), null)
      const localToken = await PasswordResetService.createResetToken({ id: 'user-local', email: 'local@example.com' })
      assert.equal((await PasswordResetService.consumeResetToken(localToken.token)).userId, 'user-local')
    })
    await LoginRateLimiter.clearAll()
    await PasswordResetService.clearAll()
  })

  it('fails closed on Redis claim errors for Redis-backed tokens but preserves memory-only tokens', async () => {
    const values = new Map()
    let failGetdel = true
    let failSet = false
    await PasswordResetService.clearAll()
    try {
      await withRedisStubs({
        set: async (key, value) => {
          if (failSet) throw new Error('redis write failed')
          values.set(key, value)
        },
        getdel: async (key) => {
          if (failGetdel) throw new Error('redis atomic claim unavailable')
          const value = values.get(key) ?? null
          values.delete(key)
          return value
        },
      }, async () => {
        const backed = await PasswordResetService.createResetToken({ id: 'redis-backed-user', email: 'backed@example.com' })
        assert.equal(await PasswordResetService.consumeResetToken(backed.token), null)
        assert.equal(values.size, 1, 'failed Redis claims leave the Redis token intact for retry')
        failGetdel = false
        assert.equal((await PasswordResetService.consumeResetToken(backed.token)).userId, 'redis-backed-user')

        failSet = true
        failGetdel = true
        const local = await PasswordResetService.createResetToken({ id: 'memory-only-user', email: 'local@example.com' })
        assert.equal((await PasswordResetService.consumeResetToken(local.token)).userId, 'memory-only-user')
      })
    } finally {
      await PasswordResetService.clearAll()
    }
  })

  it('revokes and checks tokens through Redis, memory fallback, aliases, and cleanup', async () => {
    const values = new Map()
    const calls = { sets: [], gets: [], deletes: [] }
    const originalNow = Date.now
    let now = 1_700_000_000_000
    Date.now = () => now
    await TokenRevocationService.clearAll()
    try {
      await withRedisStubs({
        set: async (...args) => { calls.sets.push(args); values.set(args[0], args[1]) },
        get: async (key) => (calls.gets.push(key), values.get(key) ?? null),
        keys: async () => [...values.keys()],
        del: async (...keys) => { calls.deletes.push(keys); keys.forEach((key) => values.delete(key)) },
      }, async () => {
        assert.equal(await TokenRevocationService.revokeUserTokens(''), null)
        assert.equal(await TokenRevocationService.isTokenRevoked('', 1), false)

        const changedAt = await TokenRevocationService.revokeUserTokens('user-1')
        assert.equal(changedAt, now)
        assert.deepEqual(calls.sets[0], ['user:passwordChangedAt:user-1', String(now)])
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 1_699_999_999), true)
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 1_700_000_000), false)
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 0), false)
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 0, now - 1), true)
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 0, now), false)

        values.delete('user:passwordChangedAt:user-1')
        assert.equal(await TokenRevocationService.isTokenRevoked('user-1', 1_699_999_999), true)

        now += 5_000
        assert.equal(await TokenRevocationService.revokeAllUserTokens('user-2'), now)
        values.set('user:passwordChangedAt:orphan', '1')
        await TokenRevocationService.clearAll()
        assert.deepEqual(calls.deletes.at(-1), ['user:passwordChangedAt:user-2', 'user:passwordChangedAt:orphan'])
      })
    } finally {
      Date.now = originalNow
      await TokenRevocationService.clearAll()
    }
  })

  it('preserves revocation checks when Redis writes, reads, or cleanup fail', async () => {
    const originalNow = Date.now
    Date.now = () => 1_800_000_000_000
    await TokenRevocationService.clearAll()
    try {
      await withRedisStubs({
        set: async () => { throw new Error('redis write failed') },
        get: async () => { throw new Error('redis read failed') },
        keys: async () => { throw new Error('redis key scan failed') },
      }, async () => {
        const changedAt = await TokenRevocationService.revokeUserTokens('fallback-user')
        assert.equal(changedAt, 1_800_000_000_000)
        assert.equal(await TokenRevocationService.isTokenRevoked('fallback-user', 1_799_999_999), true)
        await TokenRevocationService.clearAll()
      })
    } finally {
      Date.now = originalNow
      await TokenRevocationService.clearAll()
    }
  })

  it('uses Redis atomically for rate limits, forgot-password cooldowns, and 2-arg (email, clientIp) login lockouts', async () => {
    const storeValues = new Map()
    const evalCalls = []
    await LoginRateLimiter.clearAll()
    PasswordResetService.clearAll()
    clearAllRateLimitStores()

    try {
      await withRedisStubs({
        get: async (key) => storeValues.get(key) ?? null,
        set: async (...args) => {
          if (args.includes('NX') && storeValues.has(args[0])) return null
          storeValues.set(args[0], args[1])
          return 'OK'
        },
        incr: async (key) => {
          const nextVal = Number(storeValues.get(key) || 0) + 1
          storeValues.set(key, String(nextVal))
          return nextVal
        },
        decr: async (key) => {
          const nextVal = Math.max(0, Number(storeValues.get(key) || 0) - 1)
          storeValues.set(key, String(nextVal))
          return nextVal
        },
        expire: async () => 1,
        ttl: async () => 900,
        pexpire: async () => 1,
        pttl: async () => 60_000,
        del: async (...keys) => { keys.forEach((k) => storeValues.delete(k)); return keys.length },
        keys: async (pattern) => {
          const prefix = pattern.replace(/\*$/, '')
          return [...storeValues.keys()].filter((k) => k.startsWith(prefix))
        },
        eval: async (script, numKeys, key, ttlArg) => {
          evalCalls.push({ key, ttlArg, script })
          const nextVal = Number(storeValues.get(key) || 0) + 1
          storeValues.set(key, String(nextVal))
          return [nextVal, Number(ttlArg)]
        },
      }, async () => {
        // 1. 2-arg (email, clientIp) LoginRateLimiter in Redis mode
        for (let i = 0; i < 5; i++) {
          await LoginRateLimiter.recordFailedAttempt('victim@example.com', '203.0.113.10')
        }
        assert.equal(await LoginRateLimiter.isLocked('victim@example.com', '203.0.113.10'), true)
        assert.equal(await LoginRateLimiter.isLocked('victim@example.com', '198.51.100.20'), false)
        assert.equal(await LoginRateLimiter.isLocked('victim@example.com'), true)

        // 2. PasswordResetService.claimEmailCooldown in Redis SET NX EX mode
        assert.equal(await PasswordResetService.claimEmailCooldown('User@Example.com'), true)
        assert.equal(await PasswordResetService.claimEmailCooldown('user@example.com'), false)

        // 3. HybridRedisMemoryStore atomic rate limiter in Redis mode
        const prevRateFlag = process.env.ENABLE_RATE_LIMIT_IN_TESTS
        process.env.ENABLE_RATE_LIMIT_IN_TESTS = '1'
        try {
          const limiter = createRateLimiter({ windowMs: 60_000, max: 2, prefix: 'rl:test:', message: 'Too many' })
          const runMw = (ip) => new Promise((resolve) => {
            const res = {
              headers: {},
              statusCode: 200,
              set(k, v) { this.headers[k.toLowerCase()] = v; return this },
              setHeader(k, v) { this.headers[k.toLowerCase()] = v },
              getHeader(k) { return this.headers[k.toLowerCase()] },
              status(c) { this.statusCode = c; return this },
              json(b) { this.body = b; resolve(this); return this },
            }
            limiter({ ip, headers: {}, socket: { remoteAddress: ip }, app: { get: () => 1 } }, res, () => resolve({ statusCode: 200 }))
          })
          assert.equal((await runMw('203.0.113.5')).statusCode, 200)
          assert.equal((await runMw('203.0.113.5')).statusCode, 200)
          assert.equal((await runMw('203.0.113.5')).statusCode, 429)
          assert.equal(evalCalls.length, 3)
        } finally {
          if (prevRateFlag === undefined) delete process.env.ENABLE_RATE_LIMIT_IN_TESTS
          else process.env.ENABLE_RATE_LIMIT_IN_TESTS = prevRateFlag
        }
      })
    } finally {
      await LoginRateLimiter.clearAll()
      PasswordResetService.clearAll()
      clearAllRateLimitStores()
    }
  })
})
