import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prisma from '../src/config/prisma.js'
import { AuthController } from '../src/controllers/authController.js'
import { EmailVerificationService } from '../src/services/emailVerificationService.js'

function captureResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return body },
  }
}

describe('registration transaction integrity against PostgreSQL', () => {
  const email = `auth-rollback-${process.pid}-${Date.now()}@polaris-test.local`
  let createdUserId
  let createdWalletId

  after(async () => {
    // Defensive cleanup also removes any partial data if this test catches a defect.
    const user = await prisma.user.findUnique({ where: { email } })
    if (user) await prisma.user.delete({ where: { id: user.id } })
  })

  it('rolls back user and wallet creation when the welcome-ledger insert fails', async () => {
    const originalTransaction = prisma.$transaction.bind(prisma)
    const originalConsoleError = console.error

    prisma.$transaction = (callback, ...options) => originalTransaction(async (tx) => {
      const txClient = new Proxy(tx, {
        get(target, property) {
          if (property === 'user') {
            return new Proxy(target.user, {
              get(delegate, method) {
                if (method === 'create') {
                  return async (args) => {
                    const user = await delegate.create(args)
                    createdUserId = user.id
                    return user
                  }
                }
                const value = Reflect.get(delegate, method, delegate)
                return typeof value === 'function' ? value.bind(delegate) : value
              }
            })
          }
          if (property === 'wallet') {
            return new Proxy(target.wallet, {
              get(delegate, method) {
                if (method === 'create') {
                  return async (args) => {
                    const wallet = await delegate.create(args)
                    createdWalletId = wallet.id
                    return wallet
                  }
                }
                const value = Reflect.get(delegate, method, delegate)
                return typeof value === 'function' ? value.bind(delegate) : value
              }
            })
          }
          if (property === 'tokenTransaction') {
            return new Proxy(target.tokenTransaction, {
              get(delegate, method) {
                if (method === 'create') {
                  return async () => {
                    throw new Error('Injected welcome-ledger persistence failure')
                  }
                }
                const value = Reflect.get(delegate, method, delegate)
                return typeof value === 'function' ? value.bind(delegate) : value
              }
            })
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })

      return callback(txClient)
    }, ...options)

    console.error = () => {}
    try {
      const { token } = await EmailVerificationService.createPendingSignup({
        name: 'Atomic Registration',
        email,
        passwordHash: 'hashed-strong-pass-1',
      })
      const res = captureResponse()
      await AuthController.verifyEmail({
        body: { token }
      }, res)

      assert.equal(res.statusCode, 500)
      assert.match(res.body.error, /memverifikasi/i)
      assert.ok(createdUserId, 'user insert must have occurred inside the transaction')
      assert.ok(createdWalletId, 'wallet insert must have occurred before the injected ledger failure')
    } finally {
      prisma.$transaction = originalTransaction
      console.error = originalConsoleError
    }

    const [userCount, walletCount, ledgerCount] = await Promise.all([
      prisma.user.count({ where: { id: createdUserId } }),
      prisma.wallet.count({ where: { id: createdWalletId } }),
      prisma.tokenTransaction.count({ where: { userId: createdUserId } }),
    ])

    assert.equal(userCount, 0, 'registration must not leave a user after transaction failure')
    assert.equal(walletCount, 0, 'registration must not leave a wallet after transaction failure')
    assert.equal(ledgerCount, 0, 'registration must not leave a welcome ledger entry after failure')
  })
})
