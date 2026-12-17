import crypto from 'crypto';
import prisma from '../config/prisma.js';
import {
  snap,
  coreApi,
  TOKEN_PACKAGES,
  getMidtransServerKey,
  MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY
} from '../config/midtrans.js';

const SHA512_HEX_REGEX = /^[a-f0-9]{128}$/i;

/** Compare the webhook signature with the expected SHA-512 digest using equal-length buffers. */
function verifyConstantTimeSha512(expectedHex, providedHex) {
  if (typeof providedHex !== 'string') return false;
  const trimmed = providedHex.trim().toLowerCase();
  if (!SHA512_HEX_REGEX.test(trimmed)) return false;

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(trimmed, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

const TERMINAL_FAILURE_STATUSES = new Set(['expire', 'cancel', 'deny']);

/** Check whether a pending locally tracked order can be refreshed from Midtrans. */
function canSyncMidtransOrder(order) {
  if (!order || order.status !== 'PENDING') return false;
  if (typeof order.snapToken === 'string' && order.snapToken.startsWith('DEMO-SNAP-TOKEN-')) {
    return false;
  }
  const serverKey = typeof process.env.MIDTRANS_SERVER_KEY === 'string'
    ? process.env.MIDTRANS_SERVER_KEY.trim()
    : '';
  return Boolean(serverKey && serverKey !== MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY);
}

/** Apply the provider's payment status and credit a paid order only once. */
async function applyMidtransTransactionStatus(order, { transaction_status, fraud_status, payment_type }) {
  const isCaptureSuccess =
    transaction_status === 'capture' && (!fraud_status || fraud_status === 'accept');
  const isSuccess = transaction_status === 'settlement' || isCaptureSuccess;

  if (isSuccess) {
    const result = await prisma.$transaction(async (tx) => {
      // Only the request that changes the pending order may credit the wallet.
      const claimed = await tx.tokenOrder.updateMany({
        where: { id: order.id, status: 'PENDING' },
        data: {
          status: 'PAID',
          paymentType:
            typeof payment_type === 'string' && payment_type.trim()
              ? payment_type.trim()
              : 'MIDTRANS_SANDBOX',
          paidAt: new Date()
        }
      });

      if (claimed.count === 0) {
        return { outcome: 'already_processed' };
      }

      const wallet = await tx.wallet.findUnique({ where: { userId: order.userId } });
      if (!wallet) {
        const err = new Error('Dompet tidak ditemukan');
        err.statusCode = 404;
        throw err;
      }

      await tx.wallet.update({
        where: { id: wallet.id },
        data: { balance: { increment: order.tokenAmount } }
      });

      await tx.tokenTransaction.create({
        data: {
          userId: order.userId,
          walletId: wallet.id,
          amount: order.tokenAmount,
          type: 'TOPUP',
          description: `Pembelian Berhasil (${order.packageId}) via Midtrans`,
          referenceId: order.id
        }
      });

      return { outcome: 'paid' };
    });

    return result.outcome;
  }

  if (TERMINAL_FAILURE_STATUSES.has(transaction_status)) {
    await prisma.tokenOrder.updateMany({
      where: { id: order.id, status: 'PENDING' },
      data: { status: 'EXPIRED' }
    });
    return 'expired';
  }

  return 'pending';
}

/** Refresh a pending order from the payment provider when reconciliation is available. */
async function syncPendingOrderFromMidtrans(order) {
  // Keep local demo orders and completed orders out of remote reconciliation.
  if (!canSyncMidtransOrder(order)) return order;

  let gatewayStatus;
  try {
    gatewayStatus = await coreApi.transaction.status(order.id);
  } catch (syncErr) {
    const httpCode = Number(syncErr?.httpStatusCode || syncErr?.ApiResponse?.status_code);
    if (httpCode !== 404) {
      console.warn('[Midtrans Status Sync Notice]:', syncErr.message);
    }
    return order;
  }

  if (!gatewayStatus || typeof gatewayStatus !== 'object') return order;

  if (gatewayStatus.gross_amount !== undefined && gatewayStatus.gross_amount !== null) {
    const parsedAmount = Number(String(gatewayStatus.gross_amount).trim());
    if (!Number.isFinite(parsedAmount) || parsedAmount !== order.priceIdr) {
      return order;
    }
  }

  const outcome = await applyMidtransTransactionStatus(order, gatewayStatus);
  if (outcome === 'paid') {
    console.log(`[Status Sync Success] Order ${order.id} PAID. Credited ${order.tokenAmount} tokens.`);
  }
  if (outcome === 'paid' || outcome === 'expired') {
    return (await prisma.tokenOrder.findUnique({ where: { id: order.id } })) || order;
  }

  return order;
}

export class PaymentController {
  /** Return the token packages that users can purchase. */
  static async getPackages(req, res) {
    return res.json({
      packages: TOKEN_PACKAGES
    });
  }

  /**
   * Create a local order and request its Midtrans checkout token.
   * See UC-07.
   */
  static async checkout(req, res) {
    try {
      const { packageId } = req.body || {};
      const pkg = TOKEN_PACKAGES.find(p => p.id === packageId);

      if (!pkg) {
        return res.status(400).json({ error: 'Paket token tidak valid' });
      }

      // Reject missing or placeholder Midtrans server keys in production (even when using Sandbox)
      getMidtransServerKey();

      const orderId = `POLARIS-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

      // Save the local order before requesting a checkout token from Midtrans.
      const order = await prisma.tokenOrder.create({
        data: {
          id: orderId,
          userId: req.user.id,
          packageId: pkg.id,
          tokenAmount: pkg.tokens,
          priceIdr: pkg.priceIdr,
          status: 'PENDING'
        }
      });

      // 2. Request Midtrans Snap Transaction
      let snapToken = null;
      let snapRedirectUrl = null;

      try {
        const parameter = {
          transaction_details: {
            order_id: order.id,
            gross_amount: pkg.priceIdr
          },
          customer_details: {
            first_name: req.user.name,
            email: req.user.email
          },
          item_details: [{
            id: pkg.id,
            price: pkg.priceIdr,
            quantity: 1,
            name: `${pkg.tokens} Token Polaris Audio`
          }]
        };

        const transaction = await snap.createTransaction(parameter);
        snapToken = transaction.token;
        snapRedirectUrl = transaction.redirect_url;

        await prisma.tokenOrder.update({
          where: { id: order.id },
          data: { snapToken, snapRedirectUrl }
        });
      } catch (gatewayErr) {
        console.warn('[Midtrans Gateway Sandbox Notice]:', gatewayErr.message);
        if (process.env.NODE_ENV === 'production') {
          try {
            await prisma.tokenOrder.update({
              where: { id: order.id },
              data: { status: 'FAILED' }
            });
          } catch (_) {
            // Best-effort cleanup before returning gateway error
          }
          return res.status(502).json({
            error: 'Gagal menginisialisasi transaksi Midtrans. Silakan coba beberapa saat lagi.'
          });
        }
        // Development/test offline fallback when using sandbox placeholder keys
        snapToken = `DEMO-SNAP-TOKEN-${order.id}`;
        snapRedirectUrl = `https://app.sandbox.midtrans.com/snap/v2/vtweb/${snapToken}`;
        await prisma.tokenOrder.update({
          where: { id: order.id },
          data: { snapToken, snapRedirectUrl }
        });
      }

      return res.status(201).json({
        message: 'Order berhasil dibuat',
        orderId: order.id,
        snapToken,
        redirectUrl: snapRedirectUrl,
        package: pkg
      });
    } catch (err) {
      if (err?.statusCode === 503) {
        return res.status(503).json({ error: err.message });
      }
      console.error('[Payment Checkout Error]', err);
      return res.status(500).json({ error: 'Gagal membuat tagihan pembayaran' });
    }
  }

  /**
   * Validate a Midtrans notification and apply its payment status to the order.
   * See FR-7.4, UC-07.
   */
  static async handleWebhook(req, res) {
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : {};

      const {
        order_id,
        status_code,
        gross_amount,
        signature_key,
        transaction_status,
        payment_type,
        fraud_status
      } = body;

      const orderId = typeof order_id === 'string' ? order_id.trim() : '';
      if (!orderId) {
        return res.status(400).json({ error: 'Payload webhook tidak valid' });
      }

      if (typeof signature_key !== 'string' || !signature_key.trim()) {
        return res.status(401).json({ error: 'Signature key webhook wajib disertakan' });
      }

      const statusCodeStr =
        typeof status_code === 'string' || typeof status_code === 'number'
          ? String(status_code).trim()
          : '';
      const grossAmountStr =
        typeof gross_amount === 'string' || typeof gross_amount === 'number'
          ? String(gross_amount).trim()
          : '';

      if (!statusCodeStr || !grossAmountStr) {
        return res.status(400).json({ error: 'Payload webhook tidak valid' });
      }

      const serverKey = getMidtransServerKey();
      const expectedSignature = crypto
        .createHash('sha512')
        .update(`${orderId}${statusCodeStr}${grossAmountStr}${serverKey}`)
        .digest('hex');

      if (!verifyConstantTimeSha512(expectedSignature, signature_key)) {
        return res.status(401).json({ error: 'Signature key tidak valid (Invalid signature key)' });
      }

      const order = await prisma.tokenOrder.findUnique({
        where: { id: orderId }
      });

      if (!order) {
        return res.status(404).json({ error: 'Order tidak ditemukan' });
      }

      // Compare the provider amount with the original order before settling it.
      const parsedAmount = Number(grossAmountStr);
      if (!Number.isFinite(parsedAmount) || parsedAmount !== order.priceIdr) {
        return res.status(400).json({ error: 'Nominal pembayaran tidak sesuai dengan total tagihan order' });
      }

      const outcome = await applyMidtransTransactionStatus(order, {
        transaction_status,
        fraud_status,
        payment_type
      });

      if (outcome === 'already_processed') {
        return res.status(200).json({ message: 'Order sudah diproses sebelumnya' });
      }
      if (outcome === 'paid') {
        console.log(`[Webhook Success] Order ${order.id} PAID. Credited ${order.tokenAmount} tokens.`);
        return res.status(200).json({ message: 'Pembayaran berhasil dikonfirmasi' });
      }
      if (outcome === 'expired') {
        return res.status(200).json({ message: 'Order kedaluwarsa atau dibatalkan' });
      }

      return res.status(200).json({ message: 'Status transaksi dicatat' });
    } catch (err) {
      if (err?.statusCode === 503 || err?.statusCode === 404) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error('[Payment Webhook Error]', err);
      return res.status(500).json({ error: 'Gagal memproses webhook pembayaran' });
    }
  }

  /** Return the caller's order status after refreshing it when allowed. */
  static async getOrderStatus(req, res) {
    try {
      const { id } = req.params;
      const order = await prisma.tokenOrder.findUnique({
        where: { id }
      });

      if (!order) {
        return res.status(404).json({ error: 'Order tidak ditemukan' });
      }

      if (order.userId !== req.user.id && req.user.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Akses ditolak' });
      }

      // Reconcile against the provider only after checking who may view this order.
      const syncedOrder = await syncPendingOrderFromMidtrans(order);
      return res.json(syncedOrder);
    } catch (err) {
      console.error('[Order Status Error]', err);
      return res.status(500).json({ error: 'Gagal memuat status order' });
    }
  }
}
