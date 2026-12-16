import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import redis from '../src/config/redis.js'
import { createRateLimiter, isStatusPollingRequest } from '../src/middlewares/rateLimit.js'

const startTime = 1_800_000_000_000
const clientIp = '192.0.2.10'
const prefix = 'rl:whitebox:'
const counterKey = 'rl:whitebox:192.0.2.10'

function setupLimiter(t, { redisStatus = 'ready' } = {}) {
  const previousEnv = process.env.NODE_ENV
  const previousEnableFlag = process.env.ENABLE_RATE_LIMIT_IN_TESTS
  const previousStatus = redis.status
  process.env.NODE_ENV = 'production'
  delete process.env.ENABLE_RATE_LIMIT_IN_TESTS
  redis.status = redisStatus
  t.after(() => {
    if (previousEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousEnv
    if (previousEnableFlag === undefined) delete process.env.ENABLE_RATE_LIMIT_IN_TESTS
    else process.env.ENABLE_RATE_LIMIT_IN_TESTS = previousEnableFlag
    redis.status = previousStatus
  })

  let now = startTime
  t.mock.method(Date, 'now', () => now)
  const limiter = createRateLimiter({
    windowMs: 1250,
    max: 1,
    prefix,
    message: 'Too many requests',
  })
  return { limiter, advance: (ms) => { now += ms } }
}

async function runRequest(limiter, ip = clientIp) {
  const req = { ip, headers: {}, socket: { remoteAddress: ip }, app: { get: () => false } }
  const headers = new Map()
  const res = {
    setHeader(name, value) { headers.set(name.toLowerCase(), value) },
    getHeader(name) { return headers.get(name.toLowerCase()) },
    set(name, value) { this.setHeader(name, value); return this },
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
  const next = (error) => {
    if (error) throw error
    res.statusCode = 200
  }
  await limiter(req, res, next)
  return {
    status: res.statusCode,
    body: res.body,
    retryAfter: res.getHeader('Retry-After'),
    rateLimit: req.rateLimit,
  }
}

describe('Hybrid request rate limiter', () => {
  it('defaults missing Redis results and zero TTLs to a full reset window', async (t) => {
    const { limiter } = setupLimiter(t)
    const evaluate = t.mock.method(redis, 'eval', async () => [2, 0])
    evaluate.mock.mockImplementationOnce(async () => null)

    const first = await runRequest(limiter)
    assert.equal(first.status, 200)
    assert.equal(first.rateLimit.used, 1)
    assert.equal(first.rateLimit.resetTime.getTime(), 1_800_000_001_250)

    const blocked = await runRequest(limiter)
    assert.equal(blocked.status, 429)
    assert.deepEqual(blocked.body, { error: 'Too many requests', retryAfterSeconds: 2 })
    assert.equal(blocked.retryAfter, '2')
    assert.deepEqual(evaluate.mock.calls.map(({ arguments: args }) => args.slice(1)), [
      [1, counterKey, '1250'],
      [1, counterKey, '1250'],
    ])
  })

  it('sets the first Redis expiry and restores missing TTLs when EVAL is unavailable', async (t) => {
    const { limiter, advance } = setupLimiter(t)
    const originalEval = Object.getOwnPropertyDescriptor(redis, 'eval')
    Object.defineProperty(redis, 'eval', { configurable: true, value: undefined })
    t.after(() => {
      if (originalEval) Object.defineProperty(redis, 'eval', originalEval)
      else delete redis.eval
    })
    const increment = t.mock.method(redis, 'incr', async () => 3)
    increment.mock.mockImplementationOnce(async () => 1, 0)
    increment.mock.mockImplementationOnce(async () => 2, 1)
    const getTtl = t.mock.method(redis, 'pttl', async () => 0)
    getTtl.mock.mockImplementationOnce(async () => 900, 0)
    getTtl.mock.mockImplementationOnce(async () => -1, 1)
    const expire = t.mock.method(redis, 'pexpire', async () => 1)

    const first = await runRequest(limiter)
    assert.equal(first.status, 200)
    assert.equal(first.rateLimit.resetTime.getTime(), 1_800_000_000_900)
    assert.deepEqual(expire.mock.calls.map(({ arguments: args }) => args), [[counterKey, 1250]])

    advance(1000)
    const missingTtl = await runRequest(limiter)
    assert.equal(missingTtl.status, 429)
    assert.equal(missingTtl.rateLimit.resetTime.getTime(), 1_800_000_002_250)
    assert.deepEqual(expire.mock.calls.map(({ arguments: args }) => args), [
      [counterKey, 1250],
      [counterKey, 1250],
    ])

    const expiring = await runRequest(limiter)
    assert.equal(expiring.status, 429)
    assert.equal(expiring.retryAfter, '2')
    assert.equal(expire.mock.callCount(), 2)
  })

  it('enforces and resets the local counter when Redis commands fail', async (t) => {
    const { limiter, advance } = setupLimiter(t)
    t.mock.method(redis, 'eval', async () => { throw new Error('Redis write unavailable') })
    const remove = t.mock.method(redis, 'del', async () => { throw new Error('Redis delete unavailable') })

    assert.equal((await runRequest(limiter)).status, 200)
    assert.equal((await runRequest(limiter)).status, 429)
    advance(1250)
    assert.equal((await runRequest(limiter)).status, 200)
    assert.equal((await runRequest(limiter)).status, 429)

    await limiter.resetKey(clientIp)
    assert.deepEqual(remove.mock.calls.map(({ arguments: args }) => args), [[counterKey]])
    assert.equal((await runRequest(limiter)).status, 200)
  })

  it('resets only the selected Redis counter', async (t) => {
    const { limiter } = setupLimiter(t)
    const otherIp = '192.0.2.11'
    const hits = new Map()
    t.mock.method(redis, 'eval', async (_script, _keyCount, key) => {
      const count = (hits.get(key) ?? 0) + 1
      hits.set(key, count)
      return [count, 1000]
    })
    t.mock.method(redis, 'del', async (key) => Number(hits.delete(key)))

    assert.equal((await runRequest(limiter)).status, 200)
    assert.equal((await runRequest(limiter, otherIp)).status, 200)
    assert.equal((await runRequest(limiter)).status, 429)
    await limiter.resetKey(clientIp)
    assert.equal((await runRequest(limiter)).status, 200)
    assert.equal((await runRequest(limiter, otherIp)).status, 429)
  })

  it('prunes expired memory counters at capacity while preserving active clients', async (t) => {
    const { limiter, advance } = setupLimiter(t, { redisStatus: 'end' })
    for (let index = 0; index < 9999; index++) {
      const ip = `198.18.${Math.floor(index / 256)}.${index % 256}`
      await runRequest(limiter, ip)
    }
    advance(600)
    assert.equal((await runRequest(limiter)).status, 200)
    advance(650)

    const deleteEntry = t.mock.method(Map.prototype, 'delete')
    try {
      assert.equal((await runRequest(limiter, '192.0.2.20')).status, 200)
    } finally {
      deleteEntry.mock.restore()
    }
    const removedKeys = deleteEntry.mock.calls.map(({ arguments: [key] }) => key)
    assert.equal(removedKeys.filter((key) => typeof key === 'string' && key.startsWith(prefix)).length, 9999)
    assert.equal(removedKeys.includes(counterKey), false)
    assert.equal((await runRequest(limiter)).status, 429)
  })

  for (const { name, execArgv, argv } of [
    { name: 'node test flag', execArgv: ['--test'], argv: ['node', 'cli.js'] },
    { name: 'test file argument', execArgv: [], argv: ['node', '/tests/request.test.mjs'] },
  ]) {
    it(`recognizes the ${name} and keeps explicitly enabled test limits local`, async (t) => {
      const { limiter } = setupLimiter(t)
      const oldExecArgv = process.execArgv
      const oldArgv = process.argv
      process.execArgv = execArgv
      process.argv = argv
      process.env.NODE_ENV = 'development'
      t.after(() => {
        process.execArgv = oldExecArgv
        process.argv = oldArgv
      })
      const evaluate = t.mock.method(redis, 'eval', async () => [2, 1250])

      const skipped = await runRequest(limiter)
      assert.equal(skipped.status, 200)
      assert.equal(skipped.rateLimit, undefined)

      process.env.ENABLE_RATE_LIMIT_IN_TESTS = '1'
      assert.equal((await runRequest(limiter)).status, 200)
      assert.equal((await runRequest(limiter)).status, 429)
      assert.equal(evaluate.mock.callCount(), 0)
    })
  }

  it('requires a path to classify a GET request as status polling', () => {
    assert.equal(isStatusPollingRequest({ method: 'GET' }), false)
  })
})
