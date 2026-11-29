import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { WalletService } from '../src/services/walletService.js'
import { createTestUser } from './helpers/testDb.js'

describe('wallet transaction rollback and concurrency integration', () => {
  let fixture

  before(async () => {
    fixture = await createTestUser({ balance: 10 })
  })

  after(async () => {
    if (fixture?.user?.id) {
      await prisma.user.delete({ where: { id: fixture.user.id } })
    }
  })

  it('rolls back a credit balance update when ledger creation fails', async () => {
    await assert.rejects(
      WalletService.creditToken(fixture.user.id, 3, 'INVALID_TRANSACTION_TYPE', 'rollback fixture'),
    )

    const wallet = await prisma.wallet.findUnique({ where: { userId: fixture.user.id } })
    const ledgerCount = await prisma.tokenTransaction.count({ where: { userId: fixture.user.id } })
    assert.equal(wallet.balance, 10)
    assert.equal(ledgerCount, 0)
  })

  it('rolls back a debit balance update when ledger creation fails', async () => {
    await assert.rejects(
      WalletService.debitToken(fixture.user.id, 3, 'INVALID_TRANSACTION_TYPE', 'rollback fixture'),
    )

    const wallet = await prisma.wallet.findUnique({ where: { userId: fixture.user.id } })
    const ledgerCount = await prisma.tokenTransaction.count({ where: { userId: fixture.user.id } })
    assert.equal(wallet.balance, 10)
    assert.equal(ledgerCount, 0)
  })

  it('allows only one concurrent debit when both requests compete for the same balance', async () => {
    const results = await Promise.allSettled([
      WalletService.debitToken(fixture.user.id, 7, 'DEDUCTION', 'parallel debit A'),
      WalletService.debitToken(fixture.user.id, 7, 'DEDUCTION', 'parallel debit B'),
    ])

    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.statusCode, 402)

    const wallet = await prisma.wallet.findUnique({ where: { userId: fixture.user.id } })
    const ledger = await prisma.tokenTransaction.findMany({ where: { userId: fixture.user.id } })
    assert.equal(wallet.balance, 3)
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].amount, -7)
  })
})
