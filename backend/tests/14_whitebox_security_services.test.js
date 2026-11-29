import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import LoginRateLimiter from '../src/services/loginRateLimiter.js'
import PasswordResetService from '../src/services/passwordResetService.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'

describe('white-box security service branches', () => {
it('login limiter normalizes identities and locks at the documented fifth failure', async (t) => {
  await LoginRateLimiter.clearAll()
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)

  assert.equal(await LoginRateLimiter.isLocked('  '), false)
  assert.deepEqual(await LoginRateLimiter.recordFailedAttempt('  '), { count: 0, isLocked: false })

  for (let attempt = 1; attempt <= 4; attempt++) {
    assert.deepEqual(await LoginRateLimiter.recordFailedAttempt(' User@Example.com '), {
      count: attempt,
      isLocked: false,
    })
  }
  assert.equal(await LoginRateLimiter.isLocked('user@example.com'), false)
  assert.deepEqual(await LoginRateLimiter.recordFailedAttempt('USER@example.com'), { count: 5, isLocked: true })
  assert.equal(await LoginRateLimiter.isLocked('user@example.com'), true)
})

it('login limiter resets expired windows and releases an expired lock', async (t) => {
  await LoginRateLimiter.clearAll()
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)

  for (let attempt = 0; attempt < 4; attempt++) {
    await LoginRateLimiter.recordFailedAttempt('window@example.com')
  }
  now += 15 * 60 * 1000 + 1
  assert.deepEqual(await LoginRateLimiter.recordFailedAttempt('window@example.com'), {
    count: 1,
    isLocked: false,
  })

  for (let attempt = 0; attempt < 4; attempt++) {
    await LoginRateLimiter.recordFailedAttempt('lock@example.com')
  }
  await LoginRateLimiter.recordFailedAttempt('lock@example.com')
  assert.equal(await LoginRateLimiter.isLocked('lock@example.com'), true)
  now += 15 * 60 * 1000 + 1
  assert.equal(await LoginRateLimiter.isLocked('lock@example.com'), false)
})

it('successful login reset clears a user counter', async () => {
  await LoginRateLimiter.clearAll()
  await LoginRateLimiter.recordFailedAttempt('reset@example.com')
  await LoginRateLimiter.resetAttempts('reset@example.com')
  assert.deepEqual(await LoginRateLimiter.recordFailedAttempt('reset@example.com'), { count: 1, isLocked: false })
})

it('password reset tokens are hashed, normalized, single-use, and reject invalid input', async () => {
  PasswordResetService.clearAll()
  const { token, expiresAt } = await PasswordResetService.createResetToken({
    id: 'user-1',
    email: '  USER@Example.COM ',
  })

  assert.equal(typeof token, 'string')
  assert.equal(expiresAt > Date.now(), true)
  assert.deepEqual(await PasswordResetService.verifyResetToken(` ${token} `), {
    userId: 'user-1',
    email: 'user@example.com',
    expiresAt,
  })
  assert.equal(await PasswordResetService.verifyResetToken(''), null)
  assert.equal(await PasswordResetService.verifyResetToken('not-a-token'), null)

  assert.equal((await PasswordResetService.consumeResetToken(token)).userId, 'user-1')
  assert.equal(await PasswordResetService.verifyResetToken(token), null)
  assert.equal(await PasswordResetService.consumeResetToken(token), null)
})

it('password reset token expires after its one-hour validity window', async (t) => {
  PasswordResetService.clearAll()
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)

  const { token, expiresAt } = await PasswordResetService.createResetToken({ id: 'user-2', email: 'u@example.com' })
  now = expiresAt
  assert.notEqual(await PasswordResetService.verifyResetToken(token), null)
  now += 1
  assert.equal(await PasswordResetService.verifyResetToken(token), null)
  assert.equal(await PasswordResetService.consumeResetToken(token), null)
})

it('token revocation compares auth time and issued-at timestamps at the revocation boundary', async (t) => {
  await TokenRevocationService.clearAll()
  let now = 1_800_000_123_000
  t.mock.method(Date, 'now', () => now)

  assert.equal(await TokenRevocationService.revokeUserTokens(''), null)
  assert.equal(await TokenRevocationService.isTokenRevoked('', 1), false)
  const changedAt = await TokenRevocationService.revokeUserTokens('user-3')

  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', null, changedAt - 1), true)
  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', null, changedAt), false)
  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', Math.floor(changedAt / 1000) - 1), true)
  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', Math.floor(changedAt / 1000)), false)

  now += 2_000
  const renewedChangedAt = await TokenRevocationService.revokeUserTokens('user-3')
  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', Math.floor(changedAt / 1000)), true)
  await TokenRevocationService.clearAll()
  assert.equal(await TokenRevocationService.isTokenRevoked('user-3', Math.floor(renewedChangedAt / 1000) + 1), false)
})

it('login limiter isolates lockouts per (email, clientIp) to prevent cross-IP Account Lockout DoS', async () => {
  await LoginRateLimiter.clearAll()
  const attackerIp = '203.0.113.10'
  const victimIp = '198.51.100.20'

  for (let i = 0; i < 5; i++) {
    await LoginRateLimiter.recordFailedAttempt('victim@example.com', attackerIp)
  }

  assert.equal(await LoginRateLimiter.isLocked('victim@example.com', attackerIp), true)
  assert.equal(await LoginRateLimiter.isLocked('victim@example.com', victimIp), false)
  assert.equal((await LoginRateLimiter.recordFailedAttempt('victim@example.com', victimIp)).count, 1)

  await LoginRateLimiter.resetAttempts('victim@example.com', attackerIp)
  assert.equal(await LoginRateLimiter.isLocked('victim@example.com', attackerIp), false)
})
})
