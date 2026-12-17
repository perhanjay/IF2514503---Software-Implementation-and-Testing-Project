import bcrypt from 'bcryptjs';
import prisma from '../../config/prisma.js';
import { getJwtSecret } from '../../config/jwt.js';
import LoginRateLimiter from '../../services/loginRateLimiter.js';
import { createGuestEmail, isGuestEmail } from '../../config/guest.js';
import { resolveClientIp } from '../../utils/clientIp.js';
import { signAuthToken, serializeAuthUser } from './authSessionPayload.js';

/**
 * Check the user's password and account status before issuing a session token.
 * See UC-02.
 */
export async function login(req, res) {
  try {
    const { email, password, rememberMe } = req.body;

    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const clientIp = resolveClientIp(req);

    // Count failed attempts for this email and client IP together.
    if (await LoginRateLimiter.isLocked(normalizedEmail, clientIp)) {
      return res.status(429).json({
        error: 'Terlalu banyak percobaan login gagal. Akun dikunci sementara selama 15 menit.'
      });
    }

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: { wallet: true }
    });

    if (!user || isGuestEmail(user.email)) {
      await LoginRateLimiter.recordFailedAttempt(normalizedEmail, clientIp);
      return res.status(401).json({ error: 'Email atau kata sandi tidak valid. Silakan periksa kembali' });
    }

    if (!user.passwordHash) {
      return res.status(400).json({
        error: 'Akun ini terhubung dengan penyedia OAuth dan belum memiliki kata sandi. Silakan atur kata sandi melalui fitur Lupa Kata Sandi.'
      });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      await LoginRateLimiter.recordFailedAttempt(normalizedEmail, clientIp);
      return res.status(401).json({ error: 'Email atau kata sandi tidak valid. Silakan periksa kembali' });
    }

    // Clear failed attempts after the password has been verified.
    await LoginRateLimiter.resetAttempts(normalizedEmail, clientIp);

    if (user.status === 'SUSPENDED') {
      return res.status(403).json({
        error: 'Akun Anda telah ditangguhkan oleh administrator. Silakan hubungi tim dukungan.',
        reason: user.statusReason
      });
    }

    const expiresIn = rememberMe ? '30d' : (process.env.JWT_EXPIRES_IN || '7d');
    const token = signAuthToken(user, expiresIn);

    return res.json({
      message: 'Login berhasil',
      token,
      user: serializeAuthUser(user),
      wallet: {
        balance: user.wallet?.balance ?? 0
      }
    });
  } catch (err) {
    console.error('[Login Error]', err);
    return res.status(500).json({ error: 'Terjadi kesalahan pada server' });
  }
}

/** Create an isolated guest account with a starter balance and a guest session token. */
export async function guestSession(req, res) {
  try {
    getJwtSecret();
    const guestEmail = createGuestEmail();

    // Create the guest account, starter wallet, and ledger entry together.
    const guestUser = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: 'Guest Studio Engineer',
          email: guestEmail,
          passwordHash: null,
          role: 'AUDIO_ENGINEER'
        }
      });

      const wallet = await tx.wallet.create({
        data: {
          userId: user.id,
          balance: 3
        }
      });

      await tx.tokenTransaction.create({
        data: {
          userId: user.id,
          walletId: wallet.id,
          amount: 3,
          type: 'WELCOME_GRANT',
          description: 'Bonus Kuota Sesi Tamu / Instant Demo'
        }
      });

      return { ...user, wallet };
    });

    const token = signAuthToken(guestUser, '7d', { isGuest: true });

    return res.json({
      message: 'Sesi tamu berhasil diaktifkan',
      token,
      user: {
        id: guestUser.id,
        name: guestUser.name,
        email: guestUser.email,
        role: guestUser.role,
        isGuest: true
      },
      wallet: {
        balance: guestUser.wallet?.balance ?? 3
      }
    });
  } catch (err) {
    console.error('[Guest Session Error]', err);
    return res.status(500).json({ error: 'Gagal membuat sesi tamu' });
  }
}
