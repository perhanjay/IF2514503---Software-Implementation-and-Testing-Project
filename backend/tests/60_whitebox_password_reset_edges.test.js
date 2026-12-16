import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import redis from '../src/config/redis.js'
import { PasswordResetService } from '../src/services/passwordResetService.js'

function configureResetStore(t, nodeEnv) {
  const previousMode = process.env.NODE_ENV
  const previousRedisStatus = redis.status
  PasswordResetService.clearAll()
  process.env.NODE_ENV = nodeEnv
  t.after(() => {
    PasswordResetService.clearAll()
    redis.status = previousRedisStatus
    if (previousMode === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousMode
  })
}

describe('password reset Redis availability and cooldown boundaries', () => {
  it('waits for the atomic Redis claim when a previously persisted reset token is read during an outage', async (t) => {
    configureResetStore(t, 'production')
    redis.status = 'ready'
    const stored = new Map()
    const set = t.mock.method(redis, 'set', async (key, value) => { stored.set(key, value); return 'OK' })
    const getdel = t.mock.method(redis, 'getdel', async (key) => {
      const value = stored.get(key) ?? null
      stored.delete(key)
      return value
    })
    // The service can create a token from a user-id projection without an email.
    const { token, expiresAt } = await PasswordResetService.createResetToken({ id: 'reset-legacy-user' })
    assert.equal(set.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(stored.values().next().value), { userId: 'reset-legacy-user', email: '', expiresAt })

    redis.status = 'end'
    assert.equal(await PasswordResetService.consumeResetToken(token), null)
    assert.equal(getdel.mock.callCount(), 0)
    assert.equal(stored.size, 1)

    redis.status = 'ready'
    assert.deepEqual(await PasswordResetService.consumeResetToken(token), { userId: 'reset-legacy-user', email: '', expiresAt })
    assert.equal(await PasswordResetService.consumeResetToken(token), null)
    assert.equal(stored.size, 0)
  })

  it('rejects blank cooldown keys and uses normalized local cooldowns when Redis writes fail', async (t) => {
    configureResetStore(t, 'production')
    redis.status = 'ready'
    let now = 1000
    t.mock.method(Date, 'now', () => now)
    const set = t.mock.method(redis, 'set', async () => { throw new Error('Redis write unavailable') })

    assert.equal(await PasswordResetService.claimEmailCooldown(undefined), false)
    assert.equal(await PasswordResetService.claimEmailCooldown('   '), false)
    assert.equal(set.mock.callCount(), 0)
    const email = ' reset@EXAMPLE.test '
    assert.equal(await PasswordResetService.claimEmailCooldown(email, 2000), true)
    assert.equal(await PasswordResetService.claimEmailCooldown('Reset@example.test', 2000), false)
    now += 2000
    assert.equal(await PasswordResetService.claimEmailCooldown('reset@example.test', 2000), true)
    const args = set.mock.calls[0].arguments
    assert.match(args[0], /^auth:reset:cooldown:[a-f0-9]{64}$/)
    assert.deepEqual(args.slice(1), ['1', 'EX', 2, 'NX'])
  })

  it('prunes expired local cooldowns at capacity and preserves unexpired entries', async (t) => {
    configureResetStore(t, 'test')
    let now = 1000
    t.mock.method(Date, 'now', () => now)
    for (let index = 0; index < 9999; index++) {
      assert.equal(await PasswordResetService.claimEmailCooldown(`expired-${index}@example.test`, 1000), true)
    }
    const active = 'still-active@example.test'
    assert.equal(await PasswordResetService.claimEmailCooldown(active, 5000), true)
    now += 1000
    assert.equal(await PasswordResetService.claimEmailCooldown('new@example.test', 5000), true)
    assert.equal(await PasswordResetService.claimEmailCooldown('expired-0@example.test'), true)
    assert.equal(await PasswordResetService.claimEmailCooldown(active), false)
  })
})
