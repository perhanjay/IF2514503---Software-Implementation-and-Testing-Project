import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { WalletService } from '../src/services/walletService.js'

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

const wallet = { id: 'wallet-1', userId: 'user-1', balance: 10 }
const creditedWallet = { ...wallet, balance: 15 }
const debitedWallet = { ...wallet, balance: 5 }
const ledgerEntry = { id: 'tx-1', userId: 'user-1', walletId: 'wallet-1', amount: 5 }

describe('wallet service white-box branches', () => {
  it('loads wallet details with the latest 20 transactions', async () => {
    let query
    const restore = replace(prisma.wallet, 'findUnique', async (args) => (query = args, wallet))
    try {
      assert.equal(await WalletService.getWalletDetails('user-1'), wallet)
      assert.deepEqual(query.where, { userId: 'user-1' })
      assert.deepEqual(query.include.transactions, { orderBy: { createdAt: 'desc' }, take: 20 })
    } finally {
      restore()
    }
  })

  it('credits atomically and rejects a missing wallet', async () => {
    const calls = []
    const tx = {
      wallet: {
        findUnique: async () => wallet,
        update: async (args) => (calls.push(['wallet', args]), creditedWallet),
      },
      tokenTransaction: { create: async (args) => (calls.push(['ledger', args]), ledgerEntry) },
    }
    const restore = replace(prisma, '$transaction', async (callback) => callback(tx))
    try {
      const result = await WalletService.creditToken('user-1', 5, 'TOPUP', 'test', 'ref-1')
      assert.deepEqual(result, { wallet: creditedWallet, transaction: ledgerEntry })
      assert.equal(calls[0][1].data.balance.increment, 5)
      assert.equal(calls[1][1].data.referenceId, 'ref-1')
    } finally {
      restore()
    }

    const restoreMissing = replace(prisma, '$transaction', async (callback) => callback({
      wallet: { findUnique: async () => null },
    }))
    try {
      await assert.rejects(WalletService.creditToken('missing', 5, 'TOPUP', 'test'), /Dompet tidak ditemukan/)
    } finally {
      restoreMissing()
    }
  })

  it('debits atomically and reports insufficient concurrent balance with status and balance', async () => {
    let reads = 0
    const tx = {
      wallet: {
        findUnique: async () => (++reads === 1 ? wallet : debitedWallet),
        updateMany: async ({ where }) => {
          assert.deepEqual(where.balance, { gte: 5 })
          return { count: 1 }
        },
      },
      tokenTransaction: { create: async ({ data }) => ({ ...ledgerEntry, ...data }) },
    }
    let restore = replace(prisma, '$transaction', async (callback) => callback(tx))
    try {
      const result = await WalletService.debitToken('user-1', 5, 'REPAIR', 'repair')
      assert.equal(result.wallet.balance, 5)
      assert.equal(result.transaction.amount, -5)
    } finally {
      restore()
    }

    restore = replace(prisma, '$transaction', async (callback) => callback({
      wallet: {
        findUnique: async () => wallet,
        updateMany: async () => ({ count: 0 }),
      },
    }))
    try {
      await assert.rejects(WalletService.debitToken('user-1', 20, 'REPAIR', 'repair'), (error) => {
        assert.equal(error.statusCode, 402)
        assert.equal(error.currentBalance, wallet.balance)
        return true
      })
    } finally {
      restore()
    }

    restore = replace(prisma, '$transaction', async (callback) => callback({
      wallet: { findUnique: async () => null },
    }))
    try {
      await assert.rejects(WalletService.debitToken('missing', 1, 'REPAIR', 'repair'), /Dompet tidak ditemukan/)
    } finally {
      restore()
    }
  })

  it('checks balance for adequate, low, and missing wallets', async () => {
    let restore = replace(WalletService, 'getWalletDetails', async () => wallet)
    try {
      assert.equal(await WalletService.ensureSufficientBalance('user-1', 10), wallet)
    } finally {
      restore()
    }

    for (const value of [{ ...wallet, balance: 2 }, null]) {
      restore = replace(WalletService, 'getWalletDetails', async () => value)
      try {
        await assert.rejects(WalletService.ensureSufficientBalance('user-1', 5, 'repair'), (error) => {
          assert.equal(error.statusCode, 402)
          assert.match(error.message, /repair/)
          return true
        })
      } finally {
        restore()
      }
    }
  })

  it('normalizes debit race failures and rethrows unrelated debit errors', async () => {
    let restoreEnsure = replace(WalletService, 'ensureSufficientBalance', async () => wallet)
    let restoreDebit = replace(WalletService, 'debitToken', async () => {
      const error = new Error('Saldo token tidak mencukupi')
      error.statusCode = 402
      error.currentBalance = 3
      throw error
    })
    try {
      await assert.rejects(WalletService.debitWithBalanceCheck('user-1', 5, 'REPAIR', 'repair', null, 'repair'), (error) => {
        assert.equal(error.statusCode, 402)
        assert.match(error.message, /Saldo Anda: 3 Token, dibutuhkan: 5 Token/)
        return true
      })
    } finally {
      restoreDebit()
      restoreEnsure()
    }

    const unrelated = new Error('database failure')
    restoreEnsure = replace(WalletService, 'ensureSufficientBalance', async () => wallet)
    restoreDebit = replace(WalletService, 'debitToken', async () => { throw unrelated })
    try {
      await assert.rejects(WalletService.debitWithBalanceCheck('user-1', 5, 'REPAIR', 'repair'), (error) => error === unrelated)
    } finally {
      restoreDebit()
      restoreEnsure()
    }

    const insufficient = new Error('Saldo token tidak mencukupi')
    restoreEnsure = replace(WalletService, 'ensureSufficientBalance', async () => wallet)
    restoreDebit = replace(WalletService, 'debitToken', async () => { throw insufficient })
    try {
      await assert.rejects(WalletService.debitWithBalanceCheck('user-1', 5, 'REPAIR', 'repair'), (error) => {
        assert.equal(error.statusCode, 402)
        assert.match(error.message, /Saldo Anda: 0 Token/)
        return true
      })
    } finally {
      restoreDebit()
      restoreEnsure()
    }
  })

  it('preserves a transaction failure without an error message after the balance check passes', async (t) => {
    const failure = new Error()
    t.after(replace(prisma.wallet, 'findUnique', async () => wallet))
    t.after(replace(prisma, '$transaction', async () => { throw failure }))

    await assert.rejects(
      WalletService.debitWithBalanceCheck('user-1', 5, 'REPAIR', 'repair'),
      (error) => error === failure,
    )
  })

  it('claims a daily grant atomically inside prisma.$transaction with advisory lock and rejects recent claims', async () => {
    let query
    let lockAcquired = false
    const tx = {
      $executeRaw: async () => { lockAcquired = true },
      wallet: {
        findUnique: async () => wallet,
        update: async () => creditedWallet,
      },
      tokenTransaction: {
        findFirst: async (args) => (query = args, null),
        create: async (args) => ({ ...ledgerEntry, ...args.data }),
      },
    }
    let restoreTx = replace(prisma, '$transaction', async (callback) => callback(tx))
    try {
      const result = await WalletService.claimDailyTokens('user-1')
      assert.equal(lockAcquired, true)
      assert.equal(result.wallet.balance, 15)
      assert.equal(query.where.userId, 'user-1')
      assert.equal(query.where.OR.length, 3)
      assert.equal(query.where.createdAt.gt instanceof Date, true)
      assert.equal(result.transaction.amount, 2)
      assert.equal(result.transaction.type, 'WELCOME_GRANT')
      assert.equal(result.transaction.description, '[Klaim Harian] Jatah Token Gratis')
    } finally {
      restoreTx()
    }

    let updateCalled = false
    restoreTx = replace(prisma, '$transaction', async (callback) => callback({
      $executeRaw: async () => {},
      tokenTransaction: {
        findFirst: async () => ({ id: 'existing-claim' }),
        create: async () => assert.fail('duplicate daily claim must not write ledger'),
      },
      wallet: {
        findUnique: async () => wallet,
        update: async () => { updateCalled = true },
      },
    }))
    try {
      await assert.rejects(WalletService.claimDailyTokens('user-1'), /sudah mengklaim/)
      assert.equal(updateCalled, false)
    } finally {
      restoreTx()
    }
  })

  it('rejects a claim at 23h59m and allows one at the exact 24-hour boundary', async () => {
    const originalNow = Date.now
    const now = 1_800_000_000_000
    let priorClaim = new Date(now - (23 * 60 + 59) * 60_000)
    const creditCalls = []
    Date.now = () => now
    const restoreTx = replace(prisma, '$transaction', async (callback) => callback({
      $executeRaw: async () => {},
      wallet: {
        findUnique: async () => wallet,
        update: async (args) => (creditCalls.push(args), creditedWallet),
      },
      tokenTransaction: {
        findFirst: async ({ where }) => (priorClaim > where.createdAt.gt ? { id: 'recent-claim' } : null),
        create: async () => ledgerEntry,
      },
    }))
    try {
      await assert.rejects(WalletService.claimDailyTokens('user-1'), /sudah mengklaim/)
      priorClaim = new Date(now - 24 * 60 * 60_000)
      await WalletService.claimDailyTokens('user-1')
      assert.equal(creditCalls.length, 1)
    } finally {
      restoreTx()
      Date.now = originalNow
    }
  })
})
