import { WalletService } from '../services/walletService.js';

export class WalletController {
  /**
   * Return the user's current token balance and recent ledger entries.
   * See UC-06.
   */
  static async getDetails(req, res) {
    try {
      const details = await WalletService.getWalletDetails(req.user.id);
      return res.json(details);
    } catch (err) {
      console.error('[Wallet Details Error]', err);
      return res.status(500).json({ error: 'Gagal memuat informasi dompet token' });
    }
  }

  /**
   * Record a direct token top-up for a permitted administrator.
   * See UC-07.
   */
  static async topup(req, res) {
    try {
      const { amount, packageId } = req.body;
      const tokenAmount = Number(amount);

      if (!tokenAmount || tokenAmount <= 0) {
        return res.status(400).json({ error: 'Jumlah token tidak valid' });
      }

      // Direct top-ups are restricted to administrators.
      if (req.user?.role !== 'ADMIN') {
        return res.status(403).json({
          error: 'Akses ditolak: Endpoint top-up langsung hanya dapat diakses oleh administrator internal. Silakan lakukan pembayaran resmi via Midtrans.'
        });
      }

      // Record the direct top-up in the wallet ledger.
      const result = await WalletService.creditToken(
        req.user.id,
        tokenAmount,
        'TOPUP',
        `Pembelian Paket Token (${packageId || 'CUSTOM'})`,
        `INV-${Date.now()}`
      );

      return res.status(200).json({
        message: `Pembelian ${tokenAmount} token berhasil ditambahkan ke dompet Anda`,
        wallet: result.wallet,
        transaction: result.transaction
      });
    } catch (err) {
      console.error('[Wallet Topup Error]', err);
      return res.status(500).json({ error: 'Gagal memproses transaksi pembelian token' });
    }
  }

  /**
   * Apply the free daily token grant if the user has not claimed it yet.
   * See UC-09.
   */
  static async claimDaily(req, res) {
    try {
      // Guest sessions cannot receive the daily grant.
      if (req.user?.isGuest) {
        return res.status(403).json({ error: 'Akun tamu tidak dapat mengklaim jatah token harian' });
      }

      const result = await WalletService.claimDailyTokens(req.user.id);
      return res.status(200).json({
        message: 'Selamat! Jatah 2 token gratis harian telah ditambahkan ke dompet Anda',
        wallet: result.wallet,
        transaction: result.transaction
      });
    } catch (err) {
      console.error('[Claim Daily Error]', err);
      const isAlreadyClaimed = err.message?.includes('sudah mengklaim');
      return res.status(isAlreadyClaimed ? 400 : 500).json({
        error: err.message || 'Gagal mengklaim token harian'
      });
    }
  }
}
