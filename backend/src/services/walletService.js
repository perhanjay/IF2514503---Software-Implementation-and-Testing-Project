import prisma from '../config/prisma.js';

export class WalletService {
  /**
   * Mengambil saldo wallet dan ringkasan transaksi
   */
  static async getWalletDetails(userId) {
    const wallet = await prisma.wallet.findUnique({
      where: { userId },
      include: {
        transactions: {
          orderBy: { createdAt: 'desc' },
          take: 20
        }
      }
    });
    return wallet;
  }

  /**
   * Shared transactional credit primitive (reused across creditToken & claimDailyTokens)
   */
  static async _creditInTransaction(tx, userId, amount, type, description, referenceId = null) {
    const wallet = await tx.wallet.findUnique({ where: { userId } });
    if (!wallet) throw new Error('Dompet tidak ditemukan');

    const updatedWallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: { balance: { increment: amount } }
    });

    const txRecord = await tx.tokenTransaction.create({
      data: {
        userId,
        walletId: wallet.id,
        amount,
        type,
        description,
        referenceId
      }
    });

    return { wallet: updatedWallet, transaction: txRecord };
  }

  /**
   * Menambahkan saldo token (Credit) secara ACID Transaction
   */
  static async creditToken(userId, amount, type, description, referenceId = null, transaction = null) {
    const credit = (tx) => this._creditInTransaction(tx, userId, amount, type, description, referenceId);
    return transaction ? credit(transaction) : prisma.$transaction(credit);
  }

  /**
   * Memotong saldo token (Debit) secara ACID Transaction
   */
  static async debitToken(userId, amount, type, description, referenceId = null, transaction = null) {
    const debit = async (tx) => {
      const wallet = await tx.wallet.findUnique({ where: { userId } });
      if (!wallet) throw new Error('Dompet tidak ditemukan');

      const updateResult = await tx.wallet.updateMany({
        where: {
          id: wallet.id,
          balance: { gte: amount }
        },
        data: { balance: { decrement: amount } }
      });

      if (updateResult.count === 0) {
        const err = new Error('Saldo token tidak mencukupi');
        err.statusCode = 402;
        err.currentBalance = wallet.balance;
        throw err;
      }

      const updatedWallet = await tx.wallet.findUnique({ where: { id: wallet.id } });

      const txRecord = await tx.tokenTransaction.create({
        data: {
          userId,
          walletId: wallet.id,
          amount: -amount,
          type,
          description,
          referenceId
        }
      });

      return { wallet: updatedWallet, transaction: txRecord };
    };
    return transaction ? debit(transaction) : prisma.$transaction(debit);
  }

  /**
   * Validasi saldo minimum tanpa mutasi (fast-fail sebelum operasi I/O mahal)
   */
  static async ensureSufficientBalance(userId, requiredAmount, actionLabel = 'pemrosesan ini') {
    const wallet = await this.getWalletDetails(userId);
    const currentBalance = wallet ? wallet.balance : 0;
    if (!wallet || currentBalance < requiredAmount) {
      const err = new Error(
        `Saldo token tidak mencukupi untuk ${actionLabel}. Saldo Anda: ${currentBalance} Token, dibutuhkan: ${requiredAmount} Token.`
      );
      err.statusCode = 402;
      throw err;
    }
    return wallet;
  }

  /**
   * Memotong saldo dengan pesan 402 terstandarisasi dan proteksi concurrency
   */
  static async debitWithBalanceCheck(
    userId,
    requiredAmount,
    type,
    description,
    referenceId = null,
    actionLabel = 'pemrosesan ini'
  ) {
    await this.ensureSufficientBalance(userId, requiredAmount, actionLabel);
    try {
      return await this.debitToken(userId, requiredAmount, type, description, referenceId);
    } catch (err) {
      if (err?.statusCode === 402 || /Saldo token tidak mencukupi/i.test(err?.message || '')) {
        const currentBalance = err?.currentBalance ?? 0;
        const wrapped = new Error(
          `Saldo token tidak mencukupi untuk ${actionLabel}. Saldo Anda: ${currentBalance} Token, dibutuhkan: ${requiredAmount} Token.`
        );
        wrapped.statusCode = 402;
        throw wrapped;
      }
      throw err;
    }
  }

  /**
   * Klaim Token Harian (Daily Grant UC-09 / Row 113)
   */
  static async claimDailyTokens(userId) {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

    return await prisma.$transaction(async (tx) => {
      if (typeof tx.$executeRaw === 'function') {
        const lockKey = `daily_claim:${userId}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      }

      const alreadyClaimed = await tx.tokenTransaction.findFirst({
        where: {
          userId,
          OR: [
            { description: '[Klaim Harian] Jatah Token Gratis' },
            { description: 'DAILY_FREE_CLAIM' },
            { description: { contains: 'Klaim Harian' } }
          ],
          createdAt: { gt: cutoff }
        }
      });

      if (alreadyClaimed) {
        throw new Error('Anda sudah mengklaim jatah token gratis untuk hari ini');
      }

      return await this._creditInTransaction(
        tx,
        userId,
        2,
        'WELCOME_GRANT',
        '[Klaim Harian] Jatah Token Gratis'
      );
    });
  }
}
