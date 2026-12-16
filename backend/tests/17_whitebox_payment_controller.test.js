import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import prisma from '../src/config/prisma.js'
import { snap, coreApi } from '../src/config/midtrans.js'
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

function signMidtrans({ orderId, statusCode = '200', grossAmount, serverKey = process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-DemoPolarisAudioKey123' }) {
  return crypto.createHash('sha512').update(`${orderId}${statusCode}${grossAmount}${serverKey}`).digest('hex')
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

  it('rejects malformed, missing, unsigned, tampered, mismatched, and already-paid webhooks, plus production placeholder keys', async () => {
    const missingId = responseRecorder()
    await PaymentController.handleWebhook({ body: {} }, missingId)
    assert.equal(missingId.statusCode, 400)

    const missingSignature = responseRecorder()
    await PaymentController.handleWebhook({ body: {
      order_id: 'o1', status_code: '200', gross_amount: '25000', transaction_status: 'settlement'
    } }, missingSignature)
    assert.equal(missingSignature.statusCode, 401)
    assert.match(missingSignature.body.error, /signature/i)

    const missingOrder = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => null]], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'absent', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'absent', grossAmount: '25000' })
      } }, missingOrder)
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
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25001',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25001' })
      } }, wrongAmount)
    })
    assert.equal(wrongAmount.statusCode, 400)

    const paid = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => ({ ...pendingOrder, status: 'PAID' })],
      [prisma, '$transaction', async (callback) => callback({
        tokenOrder: { updateMany: async () => ({ count: 0 }) }
      })],
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000', transaction_status: 'settlement',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' })
      } }, paid)
    })
    assert.equal(paid.statusCode, 200)
    assert.match(paid.body.message, /sudah diproses/)

    const serviceFailure = responseRecorder()
    await withMocks([[prisma.tokenOrder, 'findUnique', async () => { throw new Error('database unavailable') }]], async () => {
      const original = console.error
      console.error = () => {}
      try {
        await PaymentController.handleWebhook({ body: {
          order_id: 'o1', status_code: '200', gross_amount: '25000',
          signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' })
        } }, serviceFailure)
      } finally {
        console.error = original
      }
    })
    assert.equal(serviceFailure.statusCode, 500)

    // Fails closed with 503 when NODE_ENV=production uses placeholder/empty MIDTRANS_SERVER_KEY (even in Sandbox)
    const prevEnv = process.env.NODE_ENV
    const prevKey = process.env.MIDTRANS_SERVER_KEY
    const prevIsProd = process.env.MIDTRANS_IS_PRODUCTION
    process.env.NODE_ENV = 'production'
    process.env.MIDTRANS_IS_PRODUCTION = 'false'
    process.env.MIDTRANS_SERVER_KEY = 'SB-Mid-server-DemoPolarisAudioKey123'
    try {
      const prodMisconfigWebhook = responseRecorder()
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' })
      } }, prodMisconfigWebhook)
      assert.equal(prodMisconfigWebhook.statusCode, 503)

      const prodMisconfigCheckout = responseRecorder()
      await PaymentController.checkout({ body: { packageId: 'PKG-10' }, user: { id: 'u1' } }, prodMisconfigCheckout)
      assert.equal(prodMisconfigCheckout.statusCode, 503)
    } finally {
      process.env.NODE_ENV = prevEnv
      if (prevKey === undefined) delete process.env.MIDTRANS_SERVER_KEY
      else process.env.MIDTRANS_SERVER_KEY = prevKey
      if (prevIsProd === undefined) delete process.env.MIDTRANS_IS_PRODUCTION
      else process.env.MIDTRANS_IS_PRODUCTION = prevIsProd
    }
  })

  it('settles atomically, enforces capture+fraud_status, ignores pending+accept, and records terminal/non-terminal statuses', async () => {
    const order = { id: 'o1', userId: 'u1', packageId: 'PKG-10', tokenAmount: 10, priceIdr: 25000, status: 'PENDING' }
    const transactionCalls = []
    const tx = {
      tokenOrder: { updateMany: async (args) => (transactionCalls.push(['order', args]), { count: 1 }) },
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
          order_id: 'o1', status_code: '200', gross_amount: '25000',
          signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' }),
          transaction_status: 'capture', fraud_status: 'accept', payment_type: 'card',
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
      [prisma.tokenOrder, 'updateMany', async (args) => (expirationUpdate.push(args), { count: 1 })],
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' }),
        transaction_status: 'expire'
      } }, expired)
    })
    assert.equal(expired.statusCode, 200)
    assert.equal(expirationUpdate[0].data.status, 'EXPIRED')

    // pending + fraud_status=accept MUST NOT settle!
    const pendingTxCalls = []
    const pendingAccept = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma, '$transaction', async () => { pendingTxCalls.push('tx'); }]
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' }),
        transaction_status: 'pending', fraud_status: 'accept'
      } }, pendingAccept)
    })
    assert.equal(pendingAccept.statusCode, 200)
    assert.equal(pendingAccept.body.message, 'Status transaksi dicatat')
    assert.equal(pendingTxCalls.length, 0)

    const cancelUpdates = []
    const canceled = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma.tokenOrder, 'updateMany', async (args) => (cancelUpdates.push(args), { count: 1 })],
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o1', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o1', grossAmount: '25000' }),
        transaction_status: 'cancel'
      } }, canceled)
    })
    assert.equal(canceled.statusCode, 200)
    assert.equal(cancelUpdates[0].data.status, 'EXPIRED')

    const fallbackPaymentTypeCalls = []
    const acceptedOrder = { ...order, id: 'o2' }
    const accepted = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => acceptedOrder],
      [prisma, '$transaction', async (callback) => callback({
        tokenOrder: { updateMany: async (args) => (fallbackPaymentTypeCalls.push(args), { count: 1 }) },
        wallet: { findUnique: async () => ({ id: 'w1' }), update: async () => {} },
        tokenTransaction: { create: async () => {} },
      })],
    ], async () => {
      const original = console.log
      console.log = () => {}
      try {
        await PaymentController.handleWebhook({ body: {
          order_id: 'o2', status_code: '200', gross_amount: '25000',
          signature_key: signMidtrans({ orderId: 'o2', grossAmount: '25000' }),
          transaction_status: 'settlement'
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
      await withMocks([
        [prisma.tokenOrder, 'findUnique', async () => order],
        [coreApi.transaction, 'status', async () => {
          const err = new Error('Transaction does not exist')
          err.httpStatusCode = 404
          throw err
        }],
      ], async () => {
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

  it('marks order FAILED on production Snap 502, rejects 128-hex forged signatures and sub-rupiah mismatches, and handles deny/challenge safely', async () => {
    // 1. Production checkout gateway failure marks the pre-created order FAILED before returning 502
    const prevEnv = process.env.NODE_ENV
    const prevKey = process.env.MIDTRANS_SERVER_KEY
    process.env.NODE_ENV = 'production'
    process.env.MIDTRANS_SERVER_KEY = 'SB-Mid-server-RealTestKey123'
    const prodUpdates = []
    const prodCheckoutRes = responseRecorder()
    try {
      await withMocks([
        [prisma.tokenOrder, 'create', async ({ data }) => ({ ...data })],
        [snap, 'createTransaction', async () => { throw new Error('gateway timeout') }],
        [prisma.tokenOrder, 'update', async (args) => (prodUpdates.push(args), args.data)],
      ], async () => {
        const originalWarn = console.warn
        console.warn = () => {}
        try {
          await PaymentController.checkout({
            body: { packageId: 'PKG-10' },
            user: { id: 'u1', name: 'Engineer', email: 'eng@example.test' },
          }, prodCheckoutRes)
        } finally {
          console.warn = originalWarn
        }
      })
    } finally {
      process.env.NODE_ENV = prevEnv
      if (prevKey === undefined) delete process.env.MIDTRANS_SERVER_KEY
      else process.env.MIDTRANS_SERVER_KEY = prevKey
    }
    assert.equal(prodCheckoutRes.statusCode, 502)
    assert.equal(prodUpdates.length, 1)
    assert.equal(prodUpdates[0].data.status, 'FAILED')

    // 2. Forged 128-hex signature reaches timingSafeEqual and rejects with 401
    const order = { id: 'o-sec', userId: 'u1', packageId: 'PKG-10', tokenAmount: 10, priceIdr: 25000, status: 'PENDING' }
    const forgedHexSig = 'a'.repeat(128)
    const forgedRes = responseRecorder()
    await PaymentController.handleWebhook({ body: {
      order_id: 'o-sec', status_code: '200', gross_amount: '25000',
      signature_key: forgedHexSig, transaction_status: 'settlement'
    } }, forgedRes)
    assert.equal(forgedRes.statusCode, 401)

    // 3. Exact numeric gross_amount rejects sub-rupiah deviation and non-finite strings
    for (const badAmount of ['25000.4', 'Infinity', 'NaN']) {
      const badAmtRes = responseRecorder()
      await withMocks([[prisma.tokenOrder, 'findUnique', async () => order]], async () => {
        await PaymentController.handleWebhook({ body: {
          order_id: 'o-sec', status_code: '200', gross_amount: badAmount,
          signature_key: signMidtrans({ orderId: 'o-sec', grossAmount: badAmount }),
          transaction_status: 'settlement'
        } }, badAmtRes)
      })
      assert.equal(badAmtRes.statusCode, 400)
    }

    // 4. capture + fraud_status challenge does NOT settle or expire; transaction_status deny marks EXPIRED
    const challengeUpdates = []
    const challengeRes = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma.tokenOrder, 'updateMany', async (args) => (challengeUpdates.push(args), { count: 1 })],
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o-sec', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o-sec', grossAmount: '25000' }),
        transaction_status: 'capture', fraud_status: 'challenge'
      } }, challengeRes)
    })
    assert.equal(challengeRes.statusCode, 200)
    assert.equal(challengeRes.body.message, 'Status transaksi dicatat')
    assert.equal(challengeUpdates.length, 0)

    const denyUpdates = []
    const denyRes = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => order],
      [prisma.tokenOrder, 'updateMany', async (args) => (denyUpdates.push(args), { count: 1 })],
    ], async () => {
      await PaymentController.handleWebhook({ body: {
        order_id: 'o-sec', status_code: '200', gross_amount: '25000',
        signature_key: signMidtrans({ orderId: 'o-sec', grossAmount: '25000' }),
        transaction_status: 'deny'
      } }, denyRes)
    })
    assert.equal(denyRes.statusCode, 200)
    assert.equal(denyUpdates[0].data.status, 'EXPIRED')
  })

  it('syncs pending orders from Midtrans status API when real key is configured and falls back gracefully on 404/errors', async () => {
    const prevKey = process.env.MIDTRANS_SERVER_KEY
    process.env.MIDTRANS_SERVER_KEY = 'SB-Mid-server-RealTestKey123'
    try {
      const pendingOrder = {
        id: 'o-sync-1', userId: 'owner', packageId: 'PKG-25', tokenAmount: 25,
        priceIdr: 50000, status: 'PENDING', snapToken: 'real-snap-uuid',
      }
      const paidOrder = { ...pendingOrder, status: 'PAID', paymentType: 'qris' }
      let findCalls = 0
      const txCalls = []

      const settledRes = responseRecorder()
      await withMocks([
        [prisma.tokenOrder, 'findUnique', async () => (++findCalls === 1 ? pendingOrder : paidOrder)],
        [coreApi.transaction, 'status', async () => ({
          order_id: 'o-sync-1', transaction_status: 'settlement', payment_type: 'qris', gross_amount: '50000.00',
        })],
        [prisma, '$transaction', async (cb) => cb({
          tokenOrder: { updateMany: async (args) => (txCalls.push(['order', args]), { count: 1 }) },
          wallet: {
            findUnique: async () => ({ id: 'w1', balance: 5 }),
            update: async (args) => txCalls.push(['wallet', args]),
          },
          tokenTransaction: { create: async (args) => txCalls.push(['ledger', args]) },
        })],
      ], async () => {
        const origLog = console.log
        console.log = () => {}
        try {
          await PaymentController.getOrderStatus({ params: { id: 'o-sync-1' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, settledRes)
        } finally {
          console.log = origLog
        }
      })
      assert.equal(settledRes.statusCode, 200)
      assert.equal(settledRes.body.status, 'PAID')
      assert.deepEqual(txCalls.map(([kind]) => kind), ['order', 'wallet', 'ledger'])

      // Midtrans 404 (user has not selected a payment method on Snap yet) keeps order PENDING
      const notFoundOnGatewayRes = responseRecorder()
      await withMocks([
        [prisma.tokenOrder, 'findUnique', async () => pendingOrder],
        [coreApi.transaction, 'status', async () => {
          const err = new Error('Transaction does not exist')
          err.httpStatusCode = 404
          throw err
        }],
      ], async () => {
        await PaymentController.getOrderStatus({ params: { id: 'o-sync-1' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, notFoundOnGatewayRes)
      })
      assert.equal(notFoundOnGatewayRes.statusCode, 200)
      assert.equal(notFoundOnGatewayRes.body.status, 'PENDING')

      // Offline DEMO-SNAP-TOKEN skips gateway query
      let gatewayQueried = false
      const demoOrder = { ...pendingOrder, snapToken: 'DEMO-SNAP-TOKEN-o-sync-1' }
      const demoRes = responseRecorder()
      await withMocks([
        [prisma.tokenOrder, 'findUnique', async () => demoOrder],
        [coreApi.transaction, 'status', async () => { gatewayQueried = true; return {} }],
      ], async () => {
        await PaymentController.getOrderStatus({ params: { id: 'o-sync-1' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, demoRes)
      })
      assert.equal(gatewayQueried, false)
      assert.equal(demoRes.statusCode, 200)

      // Midtrans expire updates DB order to EXPIRED
      const expiredOrder = { ...pendingOrder, status: 'EXPIRED' }
      let expireFindCalls = 0
      const expireUpdates = []
      const expiredRes = responseRecorder()
      await withMocks([
        [prisma.tokenOrder, 'findUnique', async () => (++expireFindCalls === 1 ? pendingOrder : expiredOrder)],
        [coreApi.transaction, 'status', async () => ({
          order_id: 'o-sync-1', transaction_status: 'expire', gross_amount: '50000.00',
        })],
        [prisma.tokenOrder, 'updateMany', async (args) => (expireUpdates.push(args), { count: 1 })],
      ], async () => {
        await PaymentController.getOrderStatus({ params: { id: 'o-sync-1' }, user: { id: 'owner', role: 'AUDIO_ENGINEER' } }, expiredRes)
      })
      assert.equal(expiredRes.statusCode, 200)
      assert.equal(expiredRes.body.status, 'EXPIRED')
      assert.equal(expireUpdates[0].data.status, 'EXPIRED')
    } finally {
      if (prevKey === undefined) delete process.env.MIDTRANS_SERVER_KEY
      else process.env.MIDTRANS_SERVER_KEY = prevKey
    }
  })
})

describe('payment polling and webhook failure boundaries', () => {
  const gatewayKey = 'SB-Mid-server-payment-test-fixture'
  const owner = { id: 'owner', role: 'AUDIO_ENGINEER' }
  const pending = {
    id: 'status-order', userId: owner.id, status: 'PENDING', snapToken: 'snap-fixture',
    tokenAmount: 10, packageId: 'PKG-10', priceIdr: 25000,
  }

  function setGatewayKey(t, key) {
    const previous = process.env.MIDTRANS_SERVER_KEY
    t.after(() => {
      if (previous === undefined) delete process.env.MIDTRANS_SERVER_KEY
      else process.env.MIDTRANS_SERVER_KEY = previous
    })
    if (key === undefined) delete process.env.MIDTRANS_SERVER_KEY
    else process.env.MIDTRANS_SERVER_KEY = key
  }

  async function pollOrder() {
    const res = responseRecorder()
    await PaymentController.getOrderStatus({ params: { id: pending.id }, user: owner }, res)
    return res
  }

  it('rejects missing checkout bodies and malformed webhook payloads before reading or writing any order', async (t) => {
    const fail = t.mock.fn(async () => assert.fail('an invalid request reached persistence'))
    await withMocks([
      [prisma.tokenOrder, 'create', fail],
      [prisma.tokenOrder, 'findUnique', fail],
    ], async () => {
      const checkout = responseRecorder()
      await PaymentController.checkout({ user: owner }, checkout)
      assert.equal(checkout.statusCode, 400)
      assert.equal(checkout.body.error, 'Paket token tidak valid')

      const fields = {
        order_id: pending.id, signature_key: 'test-placeholder',
        status_code: '200', gross_amount: '25000',
      }
      for (const body of [undefined, [], { ...fields, status_code: false }, { ...fields, gross_amount: {} }]) {
        const webhook = responseRecorder()
        await PaymentController.handleWebhook({ body }, webhook)
        assert.equal(webhook.statusCode, 400)
        assert.equal(webhook.body.error, 'Payload webhook tidak valid')
      }
    })
    assert.equal(fail.mock.callCount(), 0)
  })

  it('rejects non-text webhook signatures and accepts a valid digest with uppercase hex and padding', async (t) => {
    setGatewayKey(t, gatewayKey)
    const lookup = t.mock.fn(async () => pending)
    const write = t.mock.fn(async () => assert.fail('a pending notification must not change the order'))
    const body = {
      order_id: pending.id, status_code: '200', gross_amount: '25000', transaction_status: 'pending',
    }
    const digest = signMidtrans({ orderId: pending.id, grossAmount: body.gross_amount, serverKey: gatewayKey })
    await withMocks([
      [prisma.tokenOrder, 'findUnique', lookup],
      [prisma.tokenOrder, 'updateMany', write],
      [prisma, '$transaction', write],
    ], async () => {
      for (const signature_key of [123, [digest], '   ']) {
        const res = responseRecorder()
        await PaymentController.handleWebhook({ body: { ...body, signature_key } }, res)
        assert.equal(res.statusCode, 401)
        assert.equal(res.body.error, 'Signature key webhook wajib disertakan')
      }
      assert.equal(lookup.mock.callCount(), 0)

      const res = responseRecorder()
      await PaymentController.handleWebhook({ body: { ...body, signature_key: ` ${digest.toUpperCase()} ` } }, res)
      assert.equal(res.statusCode, 200)
      assert.equal(res.body.message, 'Status transaksi dicatat')
      assert.deepEqual(lookup.mock.calls.map(({ arguments: args }) => args), [[{ where: { id: pending.id } }]])
    })
    assert.equal(write.mock.callCount(), 0)
  })

  it('avoids gateway reads for settled orders and pending orders without a configured key', async (t) => {
    setGatewayKey(t, undefined)
    const paid = { ...pending, status: 'PAID' }
    const readOrder = t.mock.fn(async () => pending)
    const gateway = t.mock.fn(async () => assert.fail('this order should be served from persistence'))
    await withMocks([
      [prisma.tokenOrder, 'findUnique', readOrder],
      [coreApi.transaction, 'status', gateway],
    ], async () => {
      assert.deepEqual((await pollOrder()).body, pending)
      process.env.MIDTRANS_SERVER_KEY = gatewayKey
      readOrder.mock.mockImplementation(async () => paid)
      assert.deepEqual((await pollOrder()).body, paid)
    })
    assert.equal(gateway.mock.callCount(), 0)
  })

  it('keeps pending orders intact during gateway errors and logs only unexpected failures', async (t) => {
    setGatewayKey(t, gatewayKey)
    const warns = t.mock.method(console, 'warn', () => {})
    const gateway = t.mock.fn(async () => {
      throw Object.assign(new Error('not yet in Midtrans'), { ApiResponse: { status_code: '404' } })
    })
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => pending],
      [coreApi.transaction, 'status', gateway],
    ], async () => {
      const missing = await pollOrder()
      assert.equal(missing.statusCode, 200)
      assert.deepEqual(missing.body, pending)
      assert.equal(warns.mock.callCount(), 0)

      gateway.mock.mockImplementation(async () => {
        throw Object.assign(new Error('gateway unavailable'), { httpStatusCode: 503 })
      })
      const unavailable = await pollOrder()
      assert.equal(unavailable.statusCode, 200)
      assert.deepEqual(unavailable.body, pending)
      assert.deepEqual(warns.mock.calls.map(({ arguments: args }) => args), [
        ['[Midtrans Status Sync Notice]:', 'gateway unavailable'],
      ])
    })
    assert.deepEqual(gateway.mock.calls.map(({ arguments: args }) => args), [[pending.id], [pending.id]])
  })

  it('keeps a pending order without charging for empty replies, invalid amounts, and accepted pending status', async (t) => {
    setGatewayKey(t, gatewayKey)
    const gateway = t.mock.fn(async () => null)
    const write = t.mock.fn(async () => assert.fail('non-settled response mutated the order or wallet'))
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => pending],
      [prisma.tokenOrder, 'updateMany', write],
      [prisma, '$transaction', write],
      [coreApi.transaction, 'status', gateway],
    ], async () => {
      for (const response of [
        null,
        'invalid reply',
        { transaction_status: 'settlement', gross_amount: 'NaN' },
        { transaction_status: 'settlement', gross_amount: '25001' },
        { transaction_status: 'pending', gross_amount: '25000.00' },
      ]) {
        gateway.mock.mockImplementation(async () => response)
        const res = await pollOrder()
        assert.equal(res.statusCode, 200)
        assert.deepEqual(res.body, pending)
      }
    })
    assert.equal(gateway.mock.callCount(), 5)
    assert.equal(write.mock.callCount(), 0)
  })

  it('tries to expire a pending order and returns the last known snapshot when the order disappears before reload', async (t) => {
    setGatewayKey(t, gatewayKey)
    const read = t.mock.fn(async () => null)
    read.mock.mockImplementationOnce(async () => pending)
    const expire = t.mock.fn(async () => ({ count: 0 }))
    await withMocks([
      [prisma.tokenOrder, 'findUnique', read],
      [prisma.tokenOrder, 'updateMany', expire],
      [coreApi.transaction, 'status', async () => ({ transaction_status: 'expire' })],
    ], async () => {
      const res = await pollOrder()
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.body, pending)
    })
    assert.equal(read.mock.callCount(), 2)
    assert.deepEqual(expire.mock.calls[0].arguments, [
      { where: { id: pending.id, status: 'PENDING' }, data: { status: 'EXPIRED' } },
    ])
  })

  it('returns 404 when settlement cannot find its wallet and requests no balance or ledger writes', async (t) => {
    setGatewayKey(t, gatewayKey)
    const claim = t.mock.fn(async () => ({ count: 1 }))
    const findWallet = t.mock.fn(async () => null)
    const credit = t.mock.fn(async () => assert.fail('attempted to credit a missing wallet'))
    const ledger = t.mock.fn(async () => assert.fail('attempted to log a credit for a missing wallet'))
    const tx = {
      tokenOrder: { updateMany: claim },
      wallet: { findUnique: findWallet, update: credit },
      tokenTransaction: { create: ledger },
    }
    const transaction = t.mock.fn(async (callback) => callback(tx))
    const receipt = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'findUnique', async () => pending],
      [prisma, '$transaction', transaction],
    ], async () => {
      await PaymentController.handleWebhook({
        body: {
          order_id: pending.id, status_code: 200, gross_amount: pending.priceIdr,
          signature_key: signMidtrans({ orderId: pending.id, grossAmount: pending.priceIdr }),
          transaction_status: 'settlement',
        },
      }, receipt)
    })
    assert.equal(receipt.statusCode, 404)
    assert.equal(receipt.body.error, 'Dompet tidak ditemukan')
    assert.equal(transaction.mock.callCount(), 1)
    assert.deepEqual(claim.mock.calls[0].arguments[0].where, { id: pending.id, status: 'PENDING' })
    assert.deepEqual(findWallet.mock.calls[0].arguments, [{ where: { userId: owner.id } }])
    assert.equal(credit.mock.callCount(), 0)
    assert.equal(ledger.mock.callCount(), 0)
  })

  it('returns the production gateway error even when persisting the failed order also fails', async (t) => {
    setGatewayKey(t, gatewayKey)
    const previousMode = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    t.after(() => {
      if (previousMode === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousMode
    })
    t.mock.method(console, 'warn', () => {})
    const markFailed = t.mock.fn(async () => { throw new Error('database unavailable') })
    const res = responseRecorder()
    await withMocks([
      [prisma.tokenOrder, 'create', async () => pending],
      [prisma.tokenOrder, 'update', markFailed],
      [snap, 'createTransaction', async () => { throw new Error('gateway timeout') }],
    ], async () => {
      await PaymentController.checkout({ body: { packageId: 'PKG-10' }, user: owner }, res)
    })
    assert.equal(res.statusCode, 502)
    assert.match(res.body.error, /Gagal menginisialisasi transaksi Midtrans/)
    assert.deepEqual(markFailed.mock.calls[0].arguments, [
      { where: { id: pending.id }, data: { status: 'FAILED' } },
    ])
  })
})
