import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { AdminUserController } from '../src/controllers/adminUserController.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'
import { WalletService } from '../src/services/walletService.js'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

function setup({ users = [], counts = [0, 0, 0, 0], fail = null } = {}) {
  const calls = { count: [] }
  let countIndex = 0
  const restores = [
    replace(prisma.user, 'findMany', async (args) => (calls.findMany = args, users)),
    replace(prisma.user, 'count', async (args) => {
      calls.count.push(args)
      if (fail) throw fail
      return counts[countIndex++] ?? 0
    }),
  ]
  return { calls, restore: () => restores.reverse().forEach((fn) => fn()) }
}

function capture() {
  return {
    body: undefined,
    statusCode: 200,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return body },
  }
}

function stub(entries) {
  const restores = entries.map(([target, key, implementation]) => replace(target, key, implementation))
  return () => restores.reverse().forEach((restore) => restore())
}

describe('admin user controller white-box branches', () => {
  it('builds trimmed filters, balance sorting, pagination, and wallet defaults', async () => {
    const mock = setup({ users: [{ id: 'u-1', wallet: null }], counts: [1, 14, 9, 2] })
    const res = capture()
    try {
      await AdminUserController.listUsers({
        query: { page: '2', limit: '5', q: '  studio  ', role: 'AUDIO_ENGINEER', status: 'ACTIVE', sortBy: 'balance', order: 'asc' },
      }, res, assert.fail)
      assert.deepEqual(mock.calls.findMany.where, {
        OR: [
          { name: { contains: 'studio', mode: 'insensitive' } },
          { email: { contains: 'studio', mode: 'insensitive' } },
        ],
        role: 'AUDIO_ENGINEER',
        status: 'ACTIVE',
      })
      assert.deepEqual(mock.calls.findMany.orderBy, { wallet: { balance: 'asc' } })
      assert.equal(mock.calls.findMany.skip, 5)
      assert.equal(mock.calls.findMany.take, 5)
      assert.deepEqual(res.body.users[0].wallet, { balance: 0 })
      assert.deepEqual(res.body.pagination, { page: 2, limit: 5, total: 1, totalPages: 1 })
      assert.deepEqual(res.body.stats, { totalUsers: 14, activeEngineers: 9, suspendedAccounts: 2 })
    } finally {
      mock.restore()
    }
  })

  it('uses name and default sorting and ignores blank or unsupported filters', async () => {
    const mock = setup()
    const res = capture()
    try {
      await AdminUserController.listUsers({ query: { page: '0', limit: '-1', q: ' ', role: 'ROOT', status: 'DELETED', sortBy: 'name' } }, res, assert.fail)
      assert.deepEqual(mock.calls.findMany.where, {})
      assert.deepEqual(mock.calls.findMany.orderBy, { name: 'desc' })
      assert.deepEqual(res.body.pagination, { page: 1, limit: 1, total: 0, totalPages: 1 })

      await AdminUserController.listUsers({ query: { sortBy: 'joined', order: 'asc', role: 'ALL', status: 'ALL' } }, capture(), assert.fail)
      assert.deepEqual(mock.calls.findMany.orderBy, { createdAt: 'asc' })
    } finally {
      mock.restore()
    }
  })

  it('forwards a database error to error middleware', async () => {
    const failure = new Error('database unavailable')
    const mock = setup({ fail: failure })
    let forwarded
    try {
      await AdminUserController.listUsers({ query: {} }, capture(), (error) => { forwarded = error })
      assert.equal(forwarded, failure)
    } finally {
      mock.restore()
    }
  })

  it('returns user detail or 404 and adds session totals and empty defaults', async () => {
    let user = null
    let sessionCount = 0
    const restores = stub([
      [prisma.user, 'findUnique', async (args) => { assert.equal(args.where.id, 'u-1'); return user }],
      [prisma.session, 'count', async () => [4, 2, 1][sessionCount++]],
    ])
    try {
      const missing = capture()
      await AdminUserController.getUserDetail({ params: { id: 'u-1' } }, missing, assert.fail)
      assert.equal(missing.statusCode, 404)

      user = { id: 'u-1', wallet: null, transactions: null }
      const found = capture()
      await AdminUserController.getUserDetail({ params: { id: 'u-1' } }, found, assert.fail)
      assert.deepEqual(found.body.user.wallet, { balance: 0 })
      assert.deepEqual(found.body.user.transactions, [])
      assert.deepEqual(found.body.user.sessionStats, { total: 4, successful: 2, failed: 1 })
    } finally {
      restores()
    }
  })

  it('enforces the single-admin role policy and status-update guards and revocation', async () => {
    let userExists = { id: 'target' }
    let updated
    let revoked = 0
    const restores = stub([
      [prisma.user, 'findUnique', async () => userExists],
      [prisma.user, 'update', async (args) => (updated = args, { id: 'target', status: args.data.status })],
      [TokenRevocationService, 'revokeUserTokens', async () => { revoked++ }],
    ])
    try {
      const role = capture()
      await AdminUserController.updateRole({ params: { id: 'target' } }, role)
      assert.equal(role.statusCode, 400)

      const invalid = capture()
      await AdminUserController.updateStatus({ params: { id: 'target' }, body: { status: 'DELETED' }, user: { id: 'admin' } }, invalid, assert.fail)
      assert.equal(invalid.statusCode, 400)
      const self = capture()
      await AdminUserController.updateStatus({ params: { id: 'admin' }, body: { status: 'SUSPENDED' }, user: { id: 'admin' } }, self, assert.fail)
      assert.equal(self.statusCode, 400)

      userExists = null
      const missing = capture()
      await AdminUserController.updateStatus({ params: { id: 'gone' }, body: { status: 'ACTIVE' }, user: { id: 'admin' } }, missing, assert.fail)
      assert.equal(missing.statusCode, 404)

      userExists = { id: 'target' }
      const suspended = capture()
      await AdminUserController.updateStatus({ params: { id: 'target' }, body: { status: 'SUSPENDED', reason: 'reviewed' }, user: { id: 'admin' } }, suspended, assert.fail)
      assert.equal(revoked, 1)
      assert.equal(updated.data.statusReason, 'reviewed')
      assert.equal(suspended.body.user.status, 'SUSPENDED')

      const active = capture()
      await AdminUserController.updateStatus({ params: { id: 'target' }, body: { status: 'ACTIVE' }, user: { id: 'admin' } }, active, assert.fail)
      assert.equal(revoked, 1)
      assert.equal(updated.data.statusReason, null)
    } finally {
      restores()
    }
  })

  it('validates token adjustments and calls the matching wallet operation', async () => {
    let target = { id: 'target', wallet: { balance: 10 } }
    const credits = []
    const debits = []
    const restores = stub([
      [prisma.user, 'findUnique', async () => target],
      [WalletService, 'creditToken', async (...args) => (credits.push(args), { wallet: { balance: 15 } })],
      [WalletService, 'debitToken', async (...args) => (debits.push(args), { wallet: { balance: 5 } })],
    ])
    const request = (body) => ({ params: { id: 'target' }, body, user: { id: 'admin' } })
    try {
      for (const body of [
        { amount: 0, type: 'TOPUP', description: 'valid desc' },
        { amount: 1.5, type: 'TOPUP', description: 'valid desc' },
        { amount: 1, type: 'OTHER', description: 'valid desc' },
        { amount: 1, type: 'TOPUP', description: ' x ' },
      ]) {
        const invalid = capture()
        await AdminUserController.adjustTokens(request(body), invalid, assert.fail)
        assert.equal(invalid.statusCode, 400)
      }

      target = null
      const missing = capture()
      await AdminUserController.adjustTokens(request({ amount: 2, type: 'TOPUP', description: 'credit' }), missing, assert.fail)
      assert.equal(missing.statusCode, 404)

      target = { id: 'target', wallet: { balance: 1 } }
      target.wallet = null
      const noWallet = capture()
      await AdminUserController.adjustTokens(request({ amount: 2, type: 'DEDUCTION', description: 'debit' }), noWallet, assert.fail)
      assert.equal(noWallet.statusCode, 400)

      target.wallet = { balance: 1 }
      const insufficient = capture()
      await AdminUserController.adjustTokens(request({ amount: 2, type: 'DEDUCTION', description: 'debit' }), insufficient, assert.fail)
      assert.equal(insufficient.statusCode, 400)
      assert.equal(debits.length, 0)

      target.wallet.balance = 10
      const credited = capture()
      await AdminUserController.adjustTokens(request({ amount: 5, type: 'TOPUP', description: '  studio topup  ' }), credited, assert.fail)
      assert.equal(credits[0][3], 'studio topup')
      assert.equal(credits[0][4], 'ADM:admin')
      assert.equal(credited.body.wallet.balance, 15)

      const deducted = capture()
      await AdminUserController.adjustTokens(request({ amount: 5, type: 'DEDUCTION', description: 'studio debit' }), deducted, assert.fail)
      assert.equal(debits[0][3], 'studio debit')
      assert.equal(deducted.body.wallet.balance, 5)
    } finally {
      restores()
    }
  })

  it('revokes sessions only for an existing target and forwards service errors', async () => {
    let target = null
    const failure = new Error('revocation failed')
    let shouldFail = false
    const restores = stub([
      [prisma.user, 'findUnique', async () => target],
      [TokenRevocationService, 'revokeUserTokens', async () => { if (shouldFail) throw failure }],
    ])
    try {
      const missing = capture()
      await AdminUserController.revokeSessions({ params: { id: 'gone' } }, missing, assert.fail)
      assert.equal(missing.statusCode, 404)

      target = { id: 'target' }
      const done = capture()
      await AdminUserController.revokeSessions({ params: { id: 'target' } }, done, assert.fail)
      assert.match(done.body.message, /berhasil dicabut/)

      shouldFail = true
      let forwarded
      await AdminUserController.revokeSessions({ params: { id: 'target' } }, capture(), (error) => { forwarded = error })
      assert.equal(forwarded, failure)
    } finally {
      restores()
    }
  })

  it('forwards detail, status-update, and token-adjustment failures to error middleware', async () => {
    const failure = new Error('injected database or ledger failure')
    const restores = stub([
      [prisma.user, 'findUnique', async () => ({ id: 'target', wallet: { balance: 10 } })],
      [prisma.session, 'count', async () => { throw failure }],
      [prisma.user, 'update', async () => { throw failure }],
      [WalletService, 'creditToken', async () => { throw failure }],
    ])
    try {
      let forwarded
      await AdminUserController.getUserDetail({ params: { id: 'target' } }, capture(), (error) => { forwarded = error })
      assert.equal(forwarded, failure)

      forwarded = undefined
      await AdminUserController.updateStatus({ params: { id: 'target' }, body: { status: 'ACTIVE' }, user: { id: 'admin' } }, capture(), (error) => { forwarded = error })
      assert.equal(forwarded, failure)

      forwarded = undefined
      await AdminUserController.adjustTokens({ params: { id: 'target' }, body: { amount: 1, type: 'TOPUP', description: 'valid credit' }, user: { id: 'admin' } }, capture(), (error) => { forwarded = error })
      assert.equal(forwarded, failure)
    } finally {
      restores()
    }
  })
})
