import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { WalletController } from '../src/controllers/walletController.js'
import { WalletService } from '../src/services/walletService.js'

function responseRecorder() {
  return {
    statusCode: 200,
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

function replaceMethod(target, name, implementation) {
  const original = target[name]
  target[name] = implementation
  return () => { target[name] = original }
}

describe('wallet controller white-box branches', () => {
  it('returns wallet details and maps service failures to 500', async () => {
    let restore = replaceMethod(WalletService, 'getWalletDetails', async (id) => ({ userId: id, balance: 12 }))
    const success = responseRecorder()
    try {
      await WalletController.getDetails({ user: { id: 'user-1' } }, success)
    } finally {
      restore()
    }
    assert.deepEqual(success.body, { userId: 'user-1', balance: 12 })

    restore = replaceMethod(WalletService, 'getWalletDetails', async () => { throw new Error('db offline') })
    const failed = responseRecorder()
    const originalError = console.error
    console.error = () => {}
    try {
      await WalletController.getDetails({ user: { id: 'user-1' } }, failed)
    } finally {
      restore()
      console.error = originalError
    }
    assert.equal(failed.statusCode, 500)
    assert.equal(failed.body.error, 'Gagal memuat informasi dompet token')
  })

  it('rejects non-positive top-ups and blocks non-admins before service calls', async () => {
    const restore = replaceMethod(WalletService, 'creditToken', async () => assert.fail('creditToken must not be called'))
    try {
      for (const amount of ['0', '-2', 'not-a-number']) {
        const invalid = responseRecorder()
        await WalletController.topup({ body: { amount }, user: { id: 'engineer', role: 'ADMIN' } }, invalid)
        assert.equal(invalid.statusCode, 400)
      }
      const forbidden = responseRecorder()
      await WalletController.topup({ body: { amount: 5 }, user: { id: 'engineer', role: 'AUDIO_ENGINEER' } }, forbidden)
      assert.equal(forbidden.statusCode, 403)
    } finally {
      restore()
    }
  })

  it('credits admin top-ups and handles a credit service exception', async () => {
    const result = { wallet: { balance: 10 }, transaction: { id: 'tx-1' } }
    const calls = []
    let restore = replaceMethod(WalletService, 'creditToken', async (...args) => (calls.push(args), result))
    const success = responseRecorder()
    try {
      await WalletController.topup({ body: { amount: '5' }, user: { id: 'admin', role: 'ADMIN' } }, success)
    } finally {
      restore()
    }
    assert.equal(success.statusCode, 200)
    assert.deepEqual(calls[0].slice(0, 4), ['admin', 5, 'TOPUP', 'Pembelian Paket Token (CUSTOM)'])
    assert.deepEqual(success.body.wallet, result.wallet)

    restore = replaceMethod(WalletService, 'creditToken', async () => { throw new Error('ledger failure') })
    const failed = responseRecorder()
    const originalError = console.error
    console.error = () => {}
    try {
      await WalletController.topup({ body: { amount: 5 }, user: { id: 'admin', role: 'ADMIN' } }, failed)
    } finally {
      restore()
      console.error = originalError
    }
    assert.equal(failed.statusCode, 500)
    assert.equal(failed.body.error, 'Gagal memproses transaksi pembelian token')
  })

  it('blocks guest claims, returns successful claims, and maps claim errors', async () => {
    const guest = responseRecorder()
    await WalletController.claimDaily({ user: { id: 'guest', isGuest: true } }, guest)
    assert.equal(guest.statusCode, 403)

    const result = { wallet: { balance: 7 }, transaction: { id: 'daily-1' } }
    let restore = replaceMethod(WalletService, 'claimDailyTokens', async () => result)
    const success = responseRecorder()
    try {
      await WalletController.claimDaily({ user: { id: 'user-1', isGuest: false } }, success)
    } finally {
      restore()
    }
    assert.equal(success.statusCode, 200)
    assert.deepEqual(success.body.transaction, result.transaction)

    for (const [error, expectedStatus, expectedMessage] of [
      [new Error('Anda sudah mengklaim jatah token gratis untuk hari ini'), 400, 'Anda sudah mengklaim jatah token gratis untuk hari ini'],
      [new Error('temporary failure'), 500, 'temporary failure'],
      [new Error(''), 500, 'Gagal mengklaim token harian'],
    ]) {
      restore = replaceMethod(WalletService, 'claimDailyTokens', async () => { throw error })
      const failed = responseRecorder()
      const originalError = console.error
      console.error = () => {}
      try {
        await WalletController.claimDaily({ user: { id: 'user-1', isGuest: false } }, failed)
      } finally {
        restore()
        console.error = originalError
      }
      assert.equal(failed.statusCode, expectedStatus)
      assert.equal(failed.body.error, expectedMessage)
    }
  })
})
