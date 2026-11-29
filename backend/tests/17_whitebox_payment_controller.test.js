import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import prisma from '../src/config/prisma.js'
import { snap } from '../src/config/midtrans.js'
import { PaymentController } from '../src/controllers/paymentController.js'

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

function replace(target, key, implementation) {
  const original = target[key]
  target[key] = implementation
  return () => { target[key] = original }
}

async function withMocks(stubs, callback) {
  const restorers = stubs.map(([target, key, implementation]) => replace(target, key, implementation))
  try {
    return await callback()
  } finally {
    restorers.reverse().forEach(restore => restore())
  }
}

describe('payment controller white-box branches', () => {
  it('lists packages and handles invalid, successful, fallback, and failed checkout paths', async () => {
    const packages = responseRecorder()
    await PaymentController.getPackages({}, packages)
    assert.equal(packages.body.packages.length, 3)

    const invalid = responseRecorder()
    await PaymentController.checkout({ body: { packageId: 'missing' }, user: { id: 'u1' } }, invalid)
    assert.equal(invalid.statusCode, 400)

    const createFailure = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'create', async () => { throw new Error('database unavailable') }],
    ], async () => {
      const original = console.error
      console.error = () => {}
      try {
        await PaymentController.checkout({ body: { packageId: 'PKG-10' }, user: { id: 'u1' } }, createFailure)
      } finally {
        console.error = original
      }
    })
    assert.equal(createFailure.statusCode, 500)

    const updates = []
    const normal = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'create', async ({ data }) => ({ id: data.id })],
      [prisma.tokenOrder, 'update', async (args) => (updates.push(args), args.data)],
      [snap, 'createTransaction', async () => ({ token: 'snap-normal', redirect_url: 'https://pay.test/normal' })],
    ], async () => {
      await PaymentController.checkout({ body: { packageId: 'PKG-10' }, user: { id: 'u1', name: 'User', email: 'u@test' } }, normal)
    })
    assert.equal(normal.statusCode, 201)
    assert.equal(normal.body.snapToken, 'snap-normal')
    assert.equal(updates.length, 1)

    const fallback = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'create', async ({ data }) => ({ id: data.id })],
      [prisma.tokenOrder, 'update', async (args) => args.data],
      [snap, 'createTransaction', async () => { throw new Error('sandbox unavailable') }],
    ], async () => {
      const original = console.warn
      console.warn = () => {}
      try {
        await PaymentController.checkout({ body: { packageId: 'PKG-10' }, user: { id: 'u1', name: 'User', email: 'u@test' } }, fallback)
      } finally {
        console.warn = original
      }
    })
    assert.equal(fallback.statusCode, 201)
    assert.match(fallback.body.snapToken, /^DEMO-SNAP-TOKEN-/)
    assert.match(fallback.body.redirectUrl, /sandbox\.midtrans\.com/)
  })

  it('rejects malformed, missing, tampered, mismatched, and already-paid webhooks', async () => {
    const missingId = responseRecorder()
    await PaymentController.handleWebhook({ body: {} }, missingId)
    assert.equal(missingId.statusCode, 400)

    const missingOrder = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => null]], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'absent' } }, missingOrder)
    })
    assert.equal(missingOrder.statusCode, 404)

    const pendingOrder = { id: 'o1', userId: 'u1', packageId: 'PKG-10', tokenAmount: 10, priceIdr: 25000, status: 'PENDING' }
    const invalidSignature = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => pendingOrder]], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000', signature_key: 'bad-signature',
      } }, invalidSignature)
    })
    assert.equal(invalidSignature.statusCode, 401)

    const wrongAmount = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => pendingOrder]], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'o1', gross_amount: '25001' } }, wrongAmount)
    })
    assert.equal(wrongAmount.statusCode, 400)

    const paid = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => ({ ...pendingOrder, status: 'PAID' })]], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'o1', transaction_status: 'settlement' } }, paid)
    })
    assert.equal(paid.statusCode, 200)
    assert.match(paid.body.message, /sudah diproses/)

    const serviceFailure = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => { throw new Error('database unavailable') }]], async () => {
      const original = console.error
      console.error = () => {}
      try {
        await PaymentController.handleWebhook({ body: { order_id: 'o1' } }, serviceFailure)
      } finally {
        console.error = original
      }
    })
    assert.equal(serviceFailure.statusCode, 500)
  })

  it('settles, expires, and records non-terminal webhook statuses', async () => {
    const order = { id: 'o1', userId: 'u1', packageId: 'PKG-10', tokenAmount: 10, priceIdr: 25000, status: 'PENDING' }
    const transactionCalls = []
    const tx = {
      tokenOrder: { update: async (args) => transactionCalls.push(['order', args]) },
      wallet: {
        findUnique: async () => ({ id: 'w1', balance: 2 }),
        update: async (args) => transactionCalls.push(['wallet', args]),
      },
      tokenTransaction: { create: async (args) => transactionCalls.push(['ledger', args]) },
    }
    const settled = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma, '$transaction', async (callback) => callback(tx)],
    ], async () => {
      const original = console.log
      console.log = () => {}
      try {
        await PaymentController.handleWebhook({ body: {
          order_id: 'o1', transaction_status: 'capture', payment_type: 'card',
        } }, settled)
      } finally {
        console.log = original
      }
    })
    assert.equal(settled.statusCode, 200)
    assert.deepEqual(transactionCalls.map(([kind]) => kind), ['order', 'wallet', 'ledger'])

    const expirationUpdate = []
    const expired = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma.tokenOrder, 'update', async (args) => expirationUpdate.push(args)],
    ], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'o1', transaction_status: 'expire' } }, expired)
    })
    assert.equal(expired.statusCode, 200)
    assert.equal(expirationUpdate[0].data.status, 'EXPIRED')

    const pending = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => order]], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'o1', transaction_status: 'pending' } }, pending)
    })
    assert.equal(pending.statusCode, 200)
    assert.equal(pending.body.message, 'Status transaksi dicatat')

    const cancelUpdates = []
    const canceled = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma.tokenOrder, 'update', async (args) => cancelUpdates.push(args)],
    ], async () => {
      await PaymentController.handleWebhook({ body: { order_id: 'o1', transaction_status: 'cancel' } }, canceled)
    })
    assert.equal(canceled.statusCode, 200)
    assert.equal(cancelUpdates[0].data.status, 'EXPIRED')

    const fallbackPaymentTypeCalls = []
    const acceptedOrder = { ...order, id: 'o2' }
    const accepted = responseRecorder()
    const serverKey = process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-DemoPolarisAudioKey123'
    const signature = crypto.createHash('sha512').update(`o2${'200'}${'25000'}${serverKey}`).digest('hex')
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => acceptedOrder],
      [prisma, '$transaction', async (callback) => callback({
        tokenOrder: { update: async (args) => fallbackPaymentTypeCalls.push(args) },
        wallet: { findUnique: async () => ({ id: 'w1' }), update: async () => {} },
        tokenTransaction: { create: async () => {} },
      })],
    ], async () => {
      const original = console.log
      console.log = () => {}
      try {
        await PaymentController.handleWebhook({ body: {
          order_id: 'o2', status_code: '200', gross_amount: '25000', signature_key: signature,
          transaction_status: 'pending', fraud_status: 'accept',
        } }, accepted)
      } finally {
        console.log = original
      }
    })
    assert.equal(accepted.statusCode, 200)
    assert.equal(fallbackPaymentTypeCalls[0].data.paymentType, 'MIDTRANS_SANDBOX')
  })

  it('enforces order ownership while allowing owner and administrator reads', async () => {
    const order = { id: 'o1', userId: 'owner', status: 'PENDING' }
    const missing = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => null]], async () => {
      await PaymentController.getOrderStatus({ params: { id: 'absent' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, missing)
    })
    assert.equal(missing.statusCode, 404)

    const forbidden = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => order]], async () => {
      await PaymentController.getOrderStatus({ params: { id: 'o1' }, user: { id: 'other', role: 'AUDIO_ENGINEER' } }, forbidden)
    })
    assert.equal(forbidden.statusCode, 403)

    for (const user of [{ id: 'owner', role: 'AUDIO_ENGINEER' }, { id: 'admin', role: 'ADMIN' }]) {
      const allowed = responseRecorder()
      await withMocks([[prisma.tokenOrder, 'findUnique', async () => order]], async () => {
        await PaymentController.getOrderStatus({ params: { id: 'o1' }, user }, allowed)
      })
      assert.deepEqual(allowed.body, order)
    }

    const serviceFailure = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => { throw new Error('database unavailable') }]], async () => {
      await PaymentController.getOrderStatus({ params: { id: 'o1' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, serviceFailure)
    })
    assert.equal(serviceFailure.statusCode, 500)
  })
})
