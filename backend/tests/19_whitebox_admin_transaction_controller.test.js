import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { AdminTransactionController } from '../src/controllers/adminTransactionController.js'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

function mockPrisma({ transactions = [], total = 0, circulation = null, purchased = null, burned = null, grants = null } = {}) {
  const calls = {}
  const restores = [
    replace(prisma.tokenTransaction, 'findMany', async (args) => (calls.findMany = args, transactions)),
    replace(prisma.tokenTransaction, 'count', async (args) => (calls.count = args, total)),
    replace(prisma.tokenTransaction, 'aggregate', async ({ where }) => {
      calls.aggregates ??= {}
      calls.aggregates[where.type] = where
      return { _sum: { amount: ({ TOPUP: purchased, DEDUCTION: burned, WELCOME_GRANT: grants })[where.type] } }
    }),
    replace(prisma.wallet, 'aggregate', async (args) => (calls.circulation = args, { _sum: { balance: circulation } })),
  ]
  return { calls, restore: () => restores.reverse().forEach((fn) => fn()) }
}

function responseCapture() {
  return { body: undefined, json(body) { this.body = body; return body } }
}

describe('admin transaction controller white-box branches', () => {
  it('clamps pagination and drops invalid filters and blank search', async () => {
    const mock = mockPrisma()
    const req = { query: { page: '-4', limit: '500', type: 'UNKNOWN', startDate: 'bad', endDate: 'also-bad', q: '   ' } }
    const res = responseCapture()
    try {
      await AdminTransactionController.listTransactions(req, res, assert.fail)
      assert.deepEqual(mock.calls.findMany.where, {})
      assert.equal(mock.calls.findMany.skip, 0)
      assert.equal(mock.calls.findMany.take, 100)
      assert.deepEqual(res.body.pagination, { page: 1, limit: 100, total: 0, totalPages: 1 })
      assert.deepEqual(res.body.metrics, { totalInCirculation: 0, totalPurchased: 0, totalBurned: 0, totalGrants: 0 })
    } finally {
      mock.restore()
    }
  })

  it('builds valid type, date, search, and pagination filters and reports metrics', async () => {
    const mock = mockPrisma({
      transactions: [{ id: 'tx-1' }], total: 201, circulation: 12, purchased: 8, burned: -3, grants: 2,
    })
    const req = {
      query: {
        page: '2', limit: '25', type: 'TOPUP', startDate: '2026-01-01', endDate: '2026-01-31', q: '  studio  ',
      },
    }
    const res = responseCapture()
    try {
      await AdminTransactionController.listTransactions(req, res, assert.fail)
      const where = mock.calls.findMany.where
      assert.equal(where.type, 'TOPUP')
      assert.equal(where.createdAt.gte.toISOString(), '2026-01-01T00:00:00.000Z')
      assert.equal(where.createdAt.lte.toISOString(), '2026-01-31T00:00:00.000Z')
      assert.equal(where.OR.length, 4)
      assert.equal(where.OR[0].description.contains, 'studio')
      assert.equal(mock.calls.findMany.skip, 25)
      assert.deepEqual(res.body.pagination, { page: 2, limit: 25, total: 201, totalPages: 9 })
      assert.deepEqual(res.body.metrics, { totalInCirculation: 12, totalPurchased: 8, totalBurned: 3, totalGrants: 2 })
      assert.deepEqual(mock.calls.circulation.where, { user: { role: 'AUDIO_ENGINEER' } })
    } finally {
      mock.restore()
    }
  })

  it('accepts one valid date boundary and forwards query failures to middleware', async () => {
    const mock = mockPrisma({ total: 1 })
    const res = responseCapture()
    try {
      await AdminTransactionController.listTransactions({ query: { startDate: '2026-03-10', endDate: 'invalid' } }, res, assert.fail)
      assert.deepEqual(mock.calls.findMany.where.createdAt, { gte: new Date('2026-03-10') })

      const failure = new Error('database unavailable')
      const restore = replace(prisma.tokenTransaction, 'findMany', async () => { throw failure })
      let forwarded
      try {
        await AdminTransactionController.listTransactions({ query: {} }, responseCapture(), (error) => { forwarded = error })
      } finally {
        restore()
      }
      assert.equal(forwarded, failure)
    } finally {
      mock.restore()
    }
  })
})
