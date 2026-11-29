import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import jwt from 'jsonwebtoken'
import prisma from '../src/config/prisma.js'
import { getJwtSecret } from '../src/config/jwt.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'
import { authenticate, requireAdmin, requireAudioEngineer } from '../src/middlewares/auth.js'

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl'

function responseRecorder() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

function stubUserLookup(user) {
  const original = prisma.user.findUnique
  prisma.user.findUnique = async () => user
  return () => { prisma.user.findUnique = original }
}

function invokeGuard(middleware, user) {
  const res = responseRecorder()
  let nextCalled = false
  middleware({ user }, res, () => { nextCalled = true })
  return { res, nextCalled }
}

describe('authentication middleware white-box branches', () => {
  it('requires a unique configured JWT secret in production', () => {
    const originalEnv = process.env.NODE_ENV
    const originalSecret = process.env.JWT_SECRET
    process.env.NODE_ENV = 'production'
    try {
      delete process.env.JWT_SECRET
      assert.throws(() => getJwtSecret(), { code: 'JWT_SECRET_MISCONFIGURED' })
      process.env.JWT_SECRET = 'super_secret_polaris_jwt_key_2026_ippl'
      assert.throws(() => getJwtSecret(), { code: 'JWT_SECRET_MISCONFIGURED' })
      process.env.JWT_SECRET = 'a-unique-production-secret-configured-by-deployment'
      assert.equal(getJwtSecret(), process.env.JWT_SECRET)

      process.env.NODE_ENV = 'development'
      delete process.env.JWT_SECRET
      assert.equal(getJwtSecret(), 'super_secret_polaris_jwt_key_2026_ippl')
      process.env.JWT_SECRET = 'configured-development-secret'
      assert.equal(getJwtSecret(), process.env.JWT_SECRET)
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalEnv
      if (originalSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = originalSecret
    }
  })

  it('prevents the backend server from starting with the known development JWT secret in production', () => {
    const serverUrl = new URL('../src/server.js', import.meta.url).href
    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(serverUrl)})`,
    ], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        JWT_SECRET: 'super_secret_polaris_jwt_key_2026_ippl',
      },
    })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /JWT_SECRET_MISCONFIGURED/)
  })

  it('rejects forged development-key tokens in production before looking up users', async () => {
    const originalEnv = process.env.NODE_ENV
    const originalSecret = process.env.JWT_SECRET
    const originalFindUnique = prisma.user.findUnique
    let lookupCalled = false
    process.env.NODE_ENV = 'production'
    delete process.env.JWT_SECRET
    prisma.user.findUnique = async () => { lookupCalled = true; return { id: 'forged-admin', role: 'ADMIN' } }
    const forgedToken = jwt.sign({ userId: 'forged-admin', role: 'ADMIN' }, 'super_secret_polaris_jwt_key_2026_ippl', { expiresIn: '1h' })
    const res = responseRecorder()
    let nextCalled = false

    try {
      await authenticate({ headers: { authorization: `Bearer ${forgedToken}` } }, res, () => { nextCalled = true })
    } finally {
      prisma.user.findUnique = originalFindUnique
      if (originalEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalEnv
      if (originalSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = originalSecret
    }

    assert.equal(res.statusCode, 500)
    assert.equal(res.body.error, 'Authentication service is not configured')
    assert.equal(lookupCalled, false)
    assert.equal(nextCalled, false)
  })

  it('rejects a validly signed token when its user no longer exists', async () => {
    const restoreUserLookup = stubUserLookup(null)
    const token = jwt.sign({ userId: 'deleted-user-id' }, JWT_SECRET, { expiresIn: '1h' })
    const res = responseRecorder()
    let nextCalled = false

    try {
      await authenticate(
        { headers: { authorization: `Bearer ${token}` } },
        res,
        () => { nextCalled = true },
      )
    } finally {
      restoreUserLookup()
    }

    assert.equal(res.statusCode, 401)
    assert.equal(res.body.error, 'Unauthorized: Pengguna tidak ditemukan')
    assert.equal(nextCalled, false)
  })

  it('rejects missing, malformed, invalid, and expired bearer tokens', async () => {
    const cases = [
      [undefined, 'Unauthorized: Token tidak disertakan'],
      ['Token abc', 'Unauthorized: Token tidak disertakan'],
      ['Bearer ', 'Unauthorized: Token tidak valid'],
      ['Bearer not-a-jwt', 'Unauthorized: Token tidak valid'],
      [`Bearer ${jwt.sign({ userId: 'u1' }, 'wrong-secret', { expiresIn: '1h' })}`, 'Unauthorized: Token tidak valid'],
      [`Bearer ${jwt.sign({ userId: 'u1' }, JWT_SECRET, { expiresIn: -1 })}`,
        'Unauthorized: Sesi telah kedaluwarsa, silakan login ulang'],
    ]

    for (const [authorization, expectedError] of cases) {
      const res = responseRecorder()
      let nextCalled = false
      await authenticate({ headers: { authorization } }, res, () => { nextCalled = true })
      assert.equal(res.statusCode, 401)
      assert.equal(res.body.error, expectedError)
      assert.equal(nextCalled, false)
    }
  })

  it('supports legacy id claims, loads the wallet, and passes token timestamps to revocation checks', async () => {
    const originalFindUnique = prisma.user.findUnique
    const originalRevocationCheck = TokenRevocationService.isTokenRevoked
    const user = { id: 'legacy-id-user', status: 'ACTIVE', email: 'legacy@example.com', wallet: { balance: 8 } }
    let lookup
    let revocationArgs
    let nextCalls = 0
    prisma.user.findUnique = async (args) => (lookup = args, user)
    TokenRevocationService.isTokenRevoked = async (...args) => (revocationArgs = args, false)
    const token = jwt.sign({ id: user.id, authTime: 1_700_000_000_000 }, JWT_SECRET, { expiresIn: '1h' })
    const decoded = jwt.decode(token)
    const req = { headers: { authorization: `Bearer ${token}` } }
    const res = responseRecorder()

    try {
      await authenticate(req, res, () => { nextCalls++ })
    } finally {
      prisma.user.findUnique = originalFindUnique
      TokenRevocationService.isTokenRevoked = originalRevocationCheck
    }

    assert.deepEqual(lookup, { where: { id: user.id }, include: { wallet: true } })
    assert.deepEqual(revocationArgs, [user.id, decoded.iat, 1_700_000_000_000])
    assert.equal(req.user, user)
    assert.equal(req.user.isGuest, false)
    assert.equal(nextCalls, 1)
    assert.equal(res.statusCode, null)
  })

  it('fails closed when user lookup or revocation storage throws', async () => {
    const originalFindUnique = prisma.user.findUnique
    const originalRevocationCheck = TokenRevocationService.isTokenRevoked
    const token = jwt.sign({ userId: 'active-error-user' }, JWT_SECRET, { expiresIn: '1h' })

    try {
      prisma.user.findUnique = async () => { throw new Error('database details must not leak') }
      let nextCalled = false
      let res = responseRecorder()
      await authenticate({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true })
      assert.equal(res.statusCode, 401)
      assert.equal(res.body.error, 'Unauthorized: Token tidak valid')
      assert.equal(nextCalled, false)

      prisma.user.findUnique = async () => ({ id: 'active-error-user', status: 'ACTIVE', email: 'user@example.com' })
      TokenRevocationService.isTokenRevoked = async () => { throw new Error('redis details must not leak') }
      nextCalled = false
      res = responseRecorder()
      await authenticate({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true })
      assert.equal(res.statusCode, 401)
      assert.equal(res.body.error, 'Unauthorized: Token tidak valid')
      assert.equal(nextCalled, false)
    } finally {
      prisma.user.findUnique = originalFindUnique
      TokenRevocationService.isTokenRevoked = originalRevocationCheck
    }
  })

  it('rejects suspended users before checking token revocation', async () => {
    const restoreUserLookup = stubUserLookup({ id: 'suspended-1', status: 'SUSPENDED', email: 's@example.com' })
    const checkRevocation = TokenRevocationService.isTokenRevoked
    TokenRevocationService.isTokenRevoked = async () => { throw new Error('must not check revoked token') }
    const token = jwt.sign({ userId: 'suspended-1' }, JWT_SECRET, { expiresIn: '1h' })
    const res = responseRecorder()
    try {
      await authenticate({ headers: { authorization: `Bearer ${token}` } }, res, () => assert.fail('next called'))
    } finally {
      restoreUserLookup()
      TokenRevocationService.isTokenRevoked = checkRevocation
    }
    assert.equal(res.statusCode, 403)
    assert.match(res.body.error, /ditangguhkan/)
  })

  it('rejects revoked active-user tokens and marks guest claims on accepted users', async () => {
    const restoreUserLookup = stubUserLookup({ id: 'active-1', status: 'ACTIVE', email: 'user@example.com' })
    const checkRevocation = TokenRevocationService.isTokenRevoked
    TokenRevocationService.isTokenRevoked = async () => true
    const revokedToken = jwt.sign({ userId: 'active-1' }, JWT_SECRET, { expiresIn: '1h' })
    const revokedResponse = responseRecorder()
    try {
      await authenticate({ headers: { authorization: `Bearer ${revokedToken}` } }, revokedResponse, () => assert.fail('next called'))
    } finally {
      TokenRevocationService.isTokenRevoked = checkRevocation
    }
    assert.equal(revokedResponse.statusCode, 401)
    assert.match(revokedResponse.body.error, /kata sandi telah diperbarui/)

    const guestCases = [
      [{ id: 'guest-claim', status: 'ACTIVE', email: 'user@example.com' }, { userId: 'guest-claim', isGuest: true }, true],
      [{ id: 'guest-email', status: 'ACTIVE', email: 'guest@polaris.audio' }, { id: 'guest-email' }, true],
      [{ id: 'guest-subdomain', status: 'ACTIVE', email: 'guest-x@guest.polaris.audio' }, { id: 'guest-subdomain' }, true],
      [{ id: 'regular', status: 'ACTIVE', email: 'user@example.com' }, { userId: 'regular' }, false],
    ]
    for (const [user, claims, expectedGuest] of guestCases) {
      const restoreLookup = stubUserLookup(user)
      TokenRevocationService.isTokenRevoked = async () => false
      const token = jwt.sign(claims, JWT_SECRET, { expiresIn: '1h' })
      const req = { headers: { authorization: `Bearer ${token}` } }
      try {
        await authenticate(req, responseRecorder(), () => {})
      } finally {
        restoreLookup()
        TokenRevocationService.isTokenRevoked = checkRevocation
      }
      assert.equal(req.user.isGuest, expectedGuest)
    }
  })

  it('enforces administrator and audio-engineer role guards', () => {
    const rejected = [undefined, { role: 'AUDIO_ENGINEER' }]
    for (const user of rejected) {
      const { res, nextCalled } = invokeGuard(requireAdmin, user)
      assert.equal(res.statusCode, 403)
      assert.equal(nextCalled, false)
    }
    assert.equal(invokeGuard(requireAdmin, { role: 'ADMIN' }).nextCalled, true)

    const adminEngineerGuard = invokeGuard(requireAudioEngineer, { role: 'ADMIN' })
    assert.equal(adminEngineerGuard.res.statusCode, 403)
    assert.equal(adminEngineerGuard.nextCalled, false)
    assert.equal(invokeGuard(requireAudioEngineer, undefined).nextCalled, true)
    assert.equal(invokeGuard(requireAudioEngineer, { role: 'AUDIO_ENGINEER' }).nextCalled, true)
  })
})
