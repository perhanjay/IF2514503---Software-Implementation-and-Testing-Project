import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import prisma from '../src/config/prisma.js'
import { AuthController } from '../src/controllers/authController.js'
import LoginRateLimiter from '../src/services/loginRateLimiter.js'
import PasswordResetService from '../src/services/passwordResetService.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js'
import { EmailVerificationService } from '../src/services/emailVerificationService.js'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

function capture() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return body },
  }
}

async function withMocks(entries, callback) {
  const restores = entries.map(([target, key, implementation]) => replace(target, key, implementation))
  const originalConsoleError = console.error
  console.error = () => {}
  try {
    return await callback()
  } finally {
    restores.reverse().forEach((restore) => restore())
    console.error = originalConsoleError
  }
}

describe('auth controller white-box branches', () => {
  it('validates recovery email and prevents account enumeration', async () => {
    let foundUser = null
    let lookup
    const tokenCalls = []
    const emailCalls = []
    await withMocks([
      [prisma.user, 'findUnique', async (args) => (lookup = args, foundUser)],
      [PasswordResetService, 'createResetToken', async (user) => (tokenCalls.push(user), { token: 'reset-token' })],
      [EmailDeliveryService, 'sendPasswordResetEmail', async (payload) => (emailCalls.push(payload), payload)],
    ], async () => {
      for (const email of [undefined, 7, 'invalid-address']) {
        const res = capture()
        await AuthController.forgotPassword({ body: { email } }, res)
        assert.equal(res.statusCode, 400)
      }

      const guest = capture()
      await AuthController.forgotPassword({ body: { email: ' GUEST@POLARIS.AUDIO ' } }, guest)
      assert.match(guest.body.message, /Jika email terdaftar/)

      foundUser = null
      const unknown = capture()
      await AuthController.forgotPassword({ body: { email: ' Unknown@Example.com ' } }, unknown)
      assert.match(unknown.body.message, /Jika email terdaftar/)
      assert.deepEqual(lookup, { where: { email: 'unknown@example.com' } })

      foundUser = { id: 'user-1', name: 'Known User', email: 'known@example.com' }
      const known = capture()
      await AuthController.forgotPassword({ body: { email: 'known@example.com' } }, known)
      assert.equal(known.body.resetToken, undefined)
      assert.equal(known.body.message, unknown.body.message)
      assert.deepEqual(tokenCalls, [foundUser])
      assert.equal(emailCalls.length, 1)
      assert.equal(emailCalls[0].token, 'reset-token')
    })
  })

  it('maps recovery storage errors to a generic response', async () => {
    await withMocks([
      [prisma.user, 'findUnique', async () => { throw new Error('database unavailable') }],
    ], async () => {
      const res = capture()
      await AuthController.forgotPassword({ body: { email: 'user@example.com' } }, res)
      assert.equal(res.statusCode, 500)
      assert.match(res.body.error, /kesalahan/)
    })
  })

  it('rejects invalid, weak, oversized, and mismatched password reset requests', async () => {
    let verifiedEntry = null
    await withMocks([
      [PasswordResetService, 'verifyResetToken', async () => verifiedEntry],
    ], async () => {
      for (const body of [{}, { token: '  ' }, { token: 'valid' }]) {
        const res = capture()
        await AuthController.resetPassword({ body }, res)
        assert.equal(res.statusCode, 400)
      }

      verifiedEntry = { userId: 'user-1' }
      const invalidBodies = [
        { token: 'valid' },
        { token: 'valid', newPassword: 'short1' },
        { token: 'valid', newPassword: 'abcdefgh' },
        { token: 'valid', newPassword: `A1${'x'.repeat(127)}` },
        { token: 'valid', newPassword: 'Password1', confirmPassword: 'Different1' },
      ]
      for (const body of invalidBodies) {
        const res = capture()
        await AuthController.resetPassword({ body }, res)
        assert.equal(res.statusCode, 400)
      }
    })
  })

  it('handles missing accounts and claims the reset token before updating and revoking', async () => {
    let user = null
    const updates = []
    const consumed = []
    const revoked = []
    const order = []
    await withMocks([
      [PasswordResetService, 'verifyResetToken', async (token) => ({ userId: token === 'missing' ? 'gone' : 'user-1' })],
      [PasswordResetService, 'consumeResetToken', async (token) => (consumed.push(token), order.push('consume'), { userId: 'user-1' })],
      [TokenRevocationService, 'revokeUserTokens', async (id) => { revoked.push(id) }],
      [prisma.user, 'findUnique', async () => user],
      [prisma.user, 'update', async (args) => (order.push('update'), updates.push(args), args)],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async (password) => `hashed:${password}`],
    ], async () => {
      const missing = capture()
      await AuthController.resetPassword({ body: { token: 'missing', newPassword: 'StrongPass1' } }, missing)
      assert.equal(missing.statusCode, 404)

      user = { id: 'user-1' }
      const success = capture()
      await AuthController.resetPassword({ body: { token: ' valid-token ', newPassword: 'StrongPass1' } }, success)
      assert.equal(success.statusCode, 200)
      assert.equal(updates[0].where.id, 'user-1')
      assert.equal(updates[0].data.passwordHash, 'hashed:StrongPass1')
      assert.ok(updates[0].data.emailVerifiedAt instanceof Date)
      assert.deepEqual(consumed, ['valid-token'])
      assert.deepEqual(order, ['consume', 'update'], 'the token must be claimed before password mutation')
      assert.deepEqual(revoked, ['user-1'])
    })
  })

  it('does not update the password when a concurrent reset request has already consumed its token', async () => {
    let tokenClaimed = false
    const updates = []
    const revoked = []
    await withMocks([
      [PasswordResetService, 'verifyResetToken', async () => ({ userId: 'user-1' })],
      [PasswordResetService, 'consumeResetToken', async () => {
        if (tokenClaimed) return null
        tokenClaimed = true
        return { userId: 'user-1' }
      }],
      [TokenRevocationService, 'revokeUserTokens', async (id) => revoked.push(id)],
      [prisma.user, 'findUnique', async () => ({ id: 'user-1' })],
      [prisma.user, 'update', async (args) => (updates.push(args), args)],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async (password) => `hashed:${password}`],
    ], async () => {
      const request = () => {
        const res = capture()
        return AuthController.resetPassword({ body: { token: 'one-use-token', newPassword: 'StrongPass1' } }, res).then(() => res)
      }
      const results = await Promise.all([request(), request()])
      assert.deepEqual(results.map((res) => res.statusCode).sort(), [200, 400])
      assert.equal(updates.length, 1)
      assert.deepEqual(revoked, ['user-1'])
    })
  })

  it('returns a generic error when reset persistence fails', async () => {
    const failure = new Error('database unavailable')
    await withMocks([
      [PasswordResetService, 'verifyResetToken', async () => ({ userId: 'user-1' })],
      [PasswordResetService, 'consumeResetToken', async () => ({ userId: 'user-1' })],
      [prisma.user, 'findUnique', async () => ({ id: 'user-1' })],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async () => 'hash'],
      [prisma.user, 'update', async () => { throw failure }],
    ], async () => {
      const res = capture()
      await AuthController.resetPassword({ body: { token: 'valid-token', newPassword: 'StrongPass1' } }, res)
      assert.equal(res.statusCode, 500)
      assert.match(res.body.error, /Gagal memperbarui/)
    })
  })

  it('covers registration validation, duplicate accounts, transactional grant, and server errors', async () => {
    await withMocks([
      [prisma.user, 'findUnique', async () => null],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async (password) => `hash:${password}`],
      [jwt, 'sign', () => 'signed-registration-token'],
    ], async () => {
      const invalidBodies = [
        {},
        { name: 1, email: 'valid@example.com', password: 'StrongPass1' },
        { name: 'Name', email: 1, password: 'StrongPass1' },
        { name: 'x'.repeat(256), email: 'valid@example.com', password: 'StrongPass1' },
        { name: '<script>alert(1)</script>', email: 'valid@example.com', password: 'StrongPass1' },
        { name: 'Name', email: 'bad-email', password: 'StrongPass1' },
        { name: 'Name', email: 'valid@example.com', password: 'short' },
        { name: 'Name', email: 'valid@example.com', password: 'onlyletters' },
      ]
      for (const body of invalidBodies) {
        const res = capture()
        await AuthController.register({ body }, res)
        assert.equal(res.statusCode, 400)
      }

      await withMocks([
        [prisma.user, 'findUnique', async () => ({ id: 'existing' })],
      ], async () => {
        const duplicate = capture()
        await AuthController.register({ body: { name: 'Name', email: 'valid@example.com', password: 'StrongPass1' } }, duplicate)
        assert.equal(duplicate.statusCode, 409)
      })

      const calls = []
      const pendingSignups = []
      const sentVerifications = []
      const user = { id: 'new-user', name: 'New User', email: 'new@example.com', role: 'AUDIO_ENGINEER', status: 'ACTIVE', passwordHash: 'hashed-pw', emailVerifiedAt: new Date() }
      const wallet = { id: 'wallet-new', balance: 5 }
      await withMocks([
        [prisma.user, 'findUnique', async () => null],
        [EmailVerificationService, 'createPendingSignup', async (payload) => (pendingSignups.push(payload), { token: 'verify-tok-1', expiresAt: Date.now() + 60000 })],
        [EmailDeliveryService, 'sendVerificationEmail', async (payload) => (sentVerifications.push(payload), payload)],
      ], async () => {
        const queued = capture()
        queued.set = () => {}
        await AuthController.register({ body: { name: 'New User', email: 'new@example.com', password: 'StrongPass1' } }, queued)
        assert.equal(queued.statusCode, 202)
        assert.equal(queued.body.requiresVerification, true)
        assert.equal(queued.body.email, 'new@example.com')
        assert.equal(pendingSignups.length, 1)
        assert.equal(sentVerifications[0].token, 'verify-tok-1')
      })

      await withMocks([
        [EmailVerificationService, 'consumeVerificationToken', async () => ({ name: 'New User', email: 'new@example.com', passwordHash: 'hashed-pw' })],
        [prisma.user, 'findUnique', async () => null],
        [prisma, '$transaction', async (callback) => callback({
          user: { create: async (args) => (calls.push(['user', args]), user) },
          wallet: { create: async (args) => (calls.push(['wallet', args]), wallet) },
          tokenTransaction: { create: async (args) => (calls.push(['ledger', args]), {}) },
        })],
      ], async () => {
        const verified = capture()
        await AuthController.verifyEmail({ body: { token: 'verify-tok-1' } }, verified)
        assert.equal(verified.statusCode, 200)
        assert.equal(verified.body.token, 'signed-registration-token')
        assert.deepEqual(verified.body.wallet, { balance: 5 })
        assert.equal(calls[2][1].data.amount, 5)
        assert.equal(calls[2][1].data.type, 'WELCOME_GRANT')
      })

      await withMocks([
        [prisma.user, 'findUnique', async () => { throw new Error('database failure') }],
      ], async () => {
        const failed = capture()
        await AuthController.register({ body: { name: 'Name', email: 'valid@example.com', password: 'StrongPass1' } }, failed)
        assert.equal(failed.statusCode, 500)
      })
    })
  })

  it('covers login lockout, failed credentials, suspension, remember-me, and wallet fallback', async () => {
    let locked = false
    let user = null
    let matches = false
    const limiterCalls = []
    const tokenOptions = []
    await withMocks([
      [LoginRateLimiter, 'isLocked', async () => locked],
      [LoginRateLimiter, 'recordFailedAttempt', async (email) => limiterCalls.push(['failed', email])],
      [LoginRateLimiter, 'resetAttempts', async (email) => limiterCalls.push(['reset', email])],
      [prisma.user, 'findUnique', async () => user],
      [bcrypt, 'compare', async () => matches],
      [jwt, 'sign', (_payload, _secret, options) => (tokenOptions.push(options), 'login-token')],
    ], async () => {
      const missing = capture()
      await AuthController.login({ body: { email: '' } }, missing)
      assert.equal(missing.statusCode, 400)

      locked = true
      const blocked = capture()
      await AuthController.login({ body: { email: 'user@example.com', password: 'pass' } }, blocked)
      assert.equal(blocked.statusCode, 429)

      locked = false
      const unknown = capture()
      await AuthController.login({ body: { email: 'missing@example.com', password: 'pass' } }, unknown)
      assert.equal(unknown.statusCode, 401)

      user = { id: 'user-1', passwordHash: 'hash', status: 'ACTIVE' }
      const badPassword = capture()
      await AuthController.login({ body: { email: 'user@example.com', password: 'wrong' } }, badPassword)
      assert.equal(badPassword.statusCode, 401)

      matches = true
      user = { id: 'user-1', passwordHash: 'hash', status: 'SUSPENDED', statusReason: 'review' }
      const suspended = capture()
      await AuthController.login({ body: { email: 'user@example.com', password: 'right' } }, suspended)
      assert.equal(suspended.statusCode, 403)
      assert.equal(suspended.body.reason, 'review')

      user = { id: 'user-1', name: 'User', email: 'user@example.com', role: 'AUDIO_ENGINEER', status: 'ACTIVE', passwordHash: 'hash', wallet: null }
      const success = capture()
      await AuthController.login({ body: { email: 'user@example.com', password: 'right', rememberMe: true } }, success)
      assert.equal(success.body.token, 'login-token')
      assert.deepEqual(success.body.wallet, { balance: 0 })
      assert.equal(tokenOptions.at(-1).expiresIn, '30d')
      assert.equal(limiterCalls.filter(([kind]) => kind === 'failed').length, 2)
      assert.equal(limiterCalls.filter(([kind]) => kind === 'reset').length, 2)
    })
  })

  it('validates profile and password changes before mutating account state', async () => {
    let passwordMatches = false
    const updates = []
    const revoked = []
    await withMocks([
      [prisma.user, 'update', async (args) => (updates.push(args), { id: 'user-1', name: args.data.name || 'User', email: 'user@example.com' })],
      [bcrypt, 'compare', async () => passwordMatches],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async (password) => `hash:${password}`],
      [TokenRevocationService, 'revokeUserTokens', async (id) => revoked.push(id)],
    ], async () => {
      const profileBodies = [undefined, null, 7, '   ', 'x'.repeat(256), '<img src=x>']
      for (const name of profileBodies) {
        const res = capture()
        await AuthController.updateProfile({ body: { name }, user: { id: 'user-1' } }, res)
        assert.equal(res.statusCode, 400)
      }
      const profile = capture()
      await AuthController.updateProfile({ body: { name: '  Studio User  ' }, user: { id: 'user-1' } }, profile)
      assert.equal(updates[0].data.name, 'Studio User')

      const invalidPasswordBodies = [
        {},
        { currentPassword: 'old', newPassword: 'NewPass1', confirmPassword: 'Different1' },
        { currentPassword: 'same', newPassword: 'same', confirmPassword: 'same' },
        { currentPassword: 'old', newPassword: 'weak', confirmPassword: 'weak' },
      ]
      for (const body of invalidPasswordBodies) {
        const res = capture()
        await AuthController.changePassword({ body, user: { id: 'user-1', passwordHash: 'old-hash' } }, res)
        assert.equal(res.statusCode, 400)
      }

      const wrongCurrent = capture()
      await AuthController.changePassword({ body: { currentPassword: 'old', newPassword: 'NewPass1', confirmPassword: 'NewPass1' }, user: { id: 'user-1', passwordHash: 'old-hash' } }, wrongCurrent)
      assert.equal(wrongCurrent.statusCode, 400)

      passwordMatches = true
      const changed = capture()
      await AuthController.changePassword({ body: { currentPassword: 'old', newPassword: 'NewPass1', confirmPassword: 'NewPass1' }, user: { id: 'user-1', passwordHash: 'old-hash' } }, changed)
      assert.equal(changed.statusCode, 200)
      assert.deepEqual(updates.at(-1), { where: { id: 'user-1' }, data: { passwordHash: 'hash:NewPass1' } })
      assert.deepEqual(revoked, ['user-1'])
    })
  })

  it('creates an isolated guest account with 7d JWT and detects guest email patterns in getMe', async () => {
    const createdEmails = []
    const tokens = []
    const expiresArgs = []
    await withMocks([
      [prisma, '$transaction', async (callback) => callback({
        user: {
          create: async ({ data }) => {
            createdEmails.push(data.email)
            return { id: `guest-${createdEmails.length}`, name: data.name, email: data.email, role: 'AUDIO_ENGINEER' }
          }
        },
        wallet: { create: async () => ({ id: 'wallet-guest', balance: 3 }) },
        tokenTransaction: { create: async () => ({}) },
      })],
      [jwt, 'sign', (payload, _secret, opts) => (tokens.push(payload), expiresArgs.push(opts?.expiresIn), 'guest-token')],
      [prisma.wallet, 'findUnique', async () => null],
    ], async () => {
      const created = capture()
      await AuthController.guestSession({}, created)
      assert.equal(created.statusCode, 200)
      assert.equal(created.body.user.id, 'guest-1')
      assert.match(created.body.user.email, /^guest-[0-9a-f-]+@guest\.polaris\.audio$/)
      assert.equal(created.body.wallet.balance, 3)
      assert.equal(tokens[0].isGuest, true)
      assert.equal(expiresArgs[0], '7d')

      const meLegacy = capture()
      await AuthController.getMe({ user: { id: 'guest', name: 'Guest', email: 'guest@polaris.audio', role: 'AUDIO_ENGINEER', status: 'ACTIVE' } }, meLegacy)
      assert.equal(meLegacy.body.user.isGuest, true)
      assert.equal(meLegacy.body.wallet.balance, 0)

      const meIsolated = capture()
      await AuthController.getMe({ user: { id: 'guest-1', name: 'Guest', email: 'guest-abc@guest.polaris.audio', role: 'AUDIO_ENGINEER', status: 'ACTIVE' } }, meIsolated)
      assert.equal(meIsolated.body.user.isGuest, true)
    })
  })

  it('maps login, profile, password-change, and guest service failures', async () => {
    const failure = new Error('database unavailable')
    await withMocks([
      [LoginRateLimiter, 'isLocked', async () => false],
      [prisma.user, 'findUnique', async () => { throw failure }],
    ], async () => {
      const res = capture()
      await AuthController.login({ body: { email: 'user@example.com', password: 'pass' } }, res)
      assert.equal(res.statusCode, 500)
    })

    await withMocks([
      [prisma.user, 'update', async () => { throw failure }],
    ], async () => {
      const res = capture()
      await AuthController.updateProfile({ body: { name: 'Valid name' }, user: { id: 'user-1' } }, res)
      assert.equal(res.statusCode, 500)
    })

    await withMocks([
      [bcrypt, 'compare', async () => true],
      [bcrypt, 'genSalt', async () => 'salt'],
      [bcrypt, 'hash', async () => 'hash'],
      [prisma.user, 'update', async () => { throw failure }],
    ], async () => {
      const res = capture()
      await AuthController.changePassword({ body: { currentPassword: 'old', newPassword: 'StrongPass1', confirmPassword: 'StrongPass1' }, user: { id: 'user-1', passwordHash: 'old-hash' } }, res)
      assert.equal(res.statusCode, 500)
    })

    await withMocks([
      [prisma, '$transaction', async () => { throw failure }],
    ], async () => {
      const res = capture()
      await AuthController.guestSession({}, res)
      assert.equal(res.statusCode, 500)
    })
  })
})
