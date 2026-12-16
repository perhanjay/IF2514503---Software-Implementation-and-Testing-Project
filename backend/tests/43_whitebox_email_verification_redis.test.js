import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import redis from '../src/config/redis.js'
import { EmailVerificationService } from '../src/services/emailVerificationService.js'

const email = 'engineer@example.test'
const signup = { name: 'Engineer', email, passwordHash: 'fixture-hash' }
const latestKey = `auth:verify-latest:${email}`
const cooldownKey = `auth:verify-cooldown:${email}`
const tokenKey = (token) => `auth:verify:${createHash('sha256').update(token).digest('hex')}`

async function clearMemory() {
  process.env.NODE_ENV = 'test'
  try {
    await EmailVerificationService.clearAll()
  } finally {
    process.env.NODE_ENV = 'production'
  }
}

async function setupRedis(t) {
  const previousEnvironment = process.env.NODE_ENV
  const previousStatus = redis.status
  let now = 1_800_000_000_000
  await clearMemory()
  redis.status = 'ready'
  EmailVerificationService._setNowForTest(() => now)

  const keys = new Map()
  const get = t.mock.method(redis, 'get', async (key) => keys.get(key) ?? null)
  const set = t.mock.method(redis, 'set', async (key, value) => { keys.set(key, value); return 'OK' })
  const del = t.mock.method(redis, 'del', async (...names) => names.filter((key) => keys.delete(key)).length)
  const consume = t.mock.method(redis, 'getdel', async (key) => {
    const item = keys.get(key)
    keys.delete(key)
    return item ?? null
  })
  t.mock.method(redis, 'keys', async (glob) => [...keys.keys()].filter((key) => key.startsWith(glob.slice(0, -1))))
  t.after(async () => {
    await clearMemory()
    EmailVerificationService._setNowForTest(null)
    redis.status = previousStatus
    if (previousEnvironment === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousEnvironment
  })
  return { keys, get, set, del, consume, advance: (elapsed) => { now += elapsed } }
}

describe('Email verification with Redis persistence', () => {
  it('reads cooldown from Redis after process memory is cleared, rotates, and consumes the new token exactly once', async (t) => {
    const { keys, set, advance } = await setupRedis(t)
    const first = await EmailVerificationService.createPendingSignup({ ...signup, email: ' Engineer@Example.TEST ' })
    const persistedFirstKey = tokenKey(first.token)
    assert.equal(keys.get(latestKey), persistedFirstKey.replace('auth:verify:', ''))
    assert.equal(JSON.parse(keys.get(persistedFirstKey)).email, email)
    assert.ok(set.mock.calls.every(({ arguments: args }) => args[2] === 'EX'))
    assert.equal(set.mock.calls.find(({ arguments: args }) => args[0] === cooldownKey).arguments[3], 60)

    await clearMemory()
    await assert.rejects(EmailVerificationService.rotateVerificationToken(email), { statusCode: 429, retryAfterSeconds: 60 })
    advance(61000)
    const rotated = await EmailVerificationService.rotateVerificationToken(email)
    assert.equal(rotated.name, signup.name)
    assert.notEqual(rotated.token, first.token)
    assert.equal(keys.has(persistedFirstKey), false)
    assert.equal(await EmailVerificationService.consumeVerificationToken(first.token), null)

    const consumed = await Promise.all([
      EmailVerificationService.consumeVerificationToken(rotated.token),
      EmailVerificationService.consumeVerificationToken(rotated.token),
    ])
    const accepted = consumed.filter(Boolean)
    assert.equal(accepted.length, 1)
    assert.equal(accepted[0].email, email)
    assert.equal(accepted[0].passwordHash, signup.passwordHash)
    assert.equal(keys.size, 0)
  })

  it('keeps a Redis-backed token valid for retry after a failed atomic read, without accepting a local duplicate', async (t) => {
    const { keys, consume } = await setupRedis(t)
    const { token } = await EmailVerificationService.createPendingSignup(signup)
    consume.mock.mockImplementationOnce(async () => { throw new Error('Redis unavailable') })
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
    assert.equal(keys.has(tokenKey(token)), true)
    assert.equal((await EmailVerificationService.consumeVerificationToken(token)).email, email)
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
  })

  it('uses the local record once when Redis reads fail before a signup can be persisted', async (t) => {
    const { keys, get, consume } = await setupRedis(t)
    get.mock.mockImplementation(async () => { throw new Error('Redis unavailable') })
    consume.mock.mockImplementation(async () => { throw new Error('Redis unavailable') })

    const { token } = await EmailVerificationService.createPendingSignup(signup)
    assert.equal(keys.size, 0)
    await assert.rejects(EmailVerificationService.createPendingSignup(signup), { statusCode: 429 })
    assert.equal((await EmailVerificationService.consumeVerificationToken(token)).email, email)
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
  })

  it('rejects malformed and expired persisted records and accepts a legacy record without an expiration field', async (t) => {
    const { keys } = await setupRedis(t)
    keys.set(tokenKey('malformed'), '{invalid')
    keys.set(tokenKey('expired'), JSON.stringify({ email, expiresAt: 1 }))
    keys.set(tokenKey('legacy'), JSON.stringify({ email, name: signup.name }))
    keys.set(latestKey, 'old-latest')
    keys.set(cooldownKey, 'old-cooldown')

    assert.equal(await EmailVerificationService.consumeVerificationToken('malformed'), null)
    assert.equal(await EmailVerificationService.consumeVerificationToken('expired'), null)
    assert.deepEqual(await EmailVerificationService.consumeVerificationToken('legacy'), { email, name: signup.name })
    assert.equal(keys.size, 0)
  })

  it('removes pending signup, token index, and cooldown on rollback and leaves unrelated Redis keys', async (t) => {
    const { keys, get } = await setupRedis(t)
    const first = await EmailVerificationService.createPendingSignup(signup)
    keys.set('auth:unrelated:key', 'untouched')
    await EmailVerificationService.rollbackPendingSignup(email)
    assert.equal(await EmailVerificationService.consumeVerificationToken(first.token), null)
    assert.deepEqual([...keys.entries()], [['auth:unrelated:key', 'untouched']])

    const second = await EmailVerificationService.createPendingSignup(signup)
    assert.ok(keys.has(tokenKey(second.token)))
    get.mock.mockImplementationOnce(async () => { throw new Error('rollback read unavailable') })
    await EmailVerificationService.rollbackPendingSignup(email)
    await EmailVerificationService.clearAll()
    assert.deepEqual([...keys.entries()], [['auth:unrelated:key', 'untouched']])
    assert.equal(await EmailVerificationService.consumeVerificationToken(second.token), null)
  })

  it('treats a corrupt persisted pending payload as unavailable for resend', async (t) => {
    const { keys } = await setupRedis(t)
    keys.set(latestKey, 'fixture-digest')
    keys.set('auth:verify:fixture-digest', '{invalid')
    assert.equal(await EmailVerificationService.rotateVerificationToken(email), null)
  })

  it('uses local expiry and single-use tokens while the Redis connection is closed', async (t) => {
    const { advance, get, set, consume } = await setupRedis(t)
    redis.status = 'end'
    assert.equal(await EmailVerificationService.rotateVerificationToken(email), null)
    const created = await EmailVerificationService.createPendingSignup(signup)
    advance(60001)
    const rotated = await EmailVerificationService.rotateVerificationToken(email)
    assert.notEqual(rotated.token, created.token)
    assert.equal(await EmailVerificationService.consumeVerificationToken(created.token), null)
    assert.equal((await EmailVerificationService.consumeVerificationToken(rotated.token)).email, email)
    assert.equal(await EmailVerificationService.consumeVerificationToken(rotated.token), null)

    const expired = await EmailVerificationService.createPendingSignup(signup)
    advance(3600001)
    assert.equal(await EmailVerificationService.rotateVerificationToken(email), null)
    assert.equal(await EmailVerificationService.consumeVerificationToken(expired.token), null)
    assert.equal(get.mock.callCount(), 0)
    assert.equal(set.mock.callCount(), 0)
    assert.equal(consume.mock.callCount(), 0)
  })

  it('keeps consumption atomic when deleting secondary Redis indexes fails', async (t) => {
    const { keys, del, consume } = await setupRedis(t)
    const { token } = await EmailVerificationService.createPendingSignup(signup)
    del.mock.mockImplementation(async () => { throw new Error('Redis cleanup unavailable') })

    assert.equal((await EmailVerificationService.consumeVerificationToken(token)).email, email)
    assert.equal(keys.has(tokenKey(token)), false)
    assert.equal(keys.has(latestKey), true)
    assert.equal(keys.has(cooldownKey), true)
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
    assert.deepEqual(consume.mock.calls.map(({ arguments: args }) => args), [[tokenKey(token)], [tokenKey(token)]])
  })

  it('rejects blank and non-string tokens without reading Redis', async (t) => {
    const { consume } = await setupRedis(t)
    for (const input of [null, 12345, '   ']) {
      assert.equal(await EmailVerificationService.consumeVerificationToken(input), null)
    }
    assert.equal(consume.mock.callCount(), 0)
  })

  it('clears locally pending signups even when Redis cannot enumerate verification keys', async (t) => {
    await setupRedis(t)
    redis.status = 'end'
    const { token } = await EmailVerificationService.createPendingSignup(signup)
    redis.status = 'ready'
    redis.keys.mock.mockImplementation(async () => { throw new Error('Redis unavailable') })

    await EmailVerificationService.clearAll()
    redis.status = 'end'
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
    assert.equal(await EmailVerificationService.rotateVerificationToken(email), null)
  })
})
