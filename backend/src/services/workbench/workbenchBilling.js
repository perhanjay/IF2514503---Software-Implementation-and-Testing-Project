import prisma from '../../config/prisma.js';
import { WalletService } from '../walletService.js';

/** Return the charge for a failed Workbench operation if it has not been refunded. */
export async function autoRefundWorkbenchTokens(userId, amount, description, referenceId) {
  try {
    const existingRefund = await prisma.tokenTransaction.findFirst({
      where: {
        userId,
        referenceId,
        type: 'REFUND'
      }
    });
    if (existingRefund) return existingRefund;
    return await WalletService.creditToken(userId, amount, 'REFUND', description, referenceId);
  } catch (refundErr) {
    console.error('[Workbench Auto-Refund Failed]', refundErr);
    return null;
  }
}
