import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../config/prisma.js';
import { getJwtSecret } from '../config/jwt.js';
import { WalletService } from '../services/walletService.js';
import LoginRateLimiter from '../services/loginRateLimiter.js';
import TokenRevocationService from '../services/tokenRevocationService.js';
import PasswordResetService from '../services/passwordResetService.js';
import { EmailDeliveryService } from '../services/emailDeliveryService.js';
import { EmailVerificationService } from '../services/emailVerificationService.js';
import { createVerifiedUserWithWelcomeGrant } from '../services/verifiedUserService.js';
import { GoogleOAuthService } from '../services/googleOAuthService.js';
import { TurnstileService } from '../services/turnstileService.js';
import { createGuestEmail, isGuestEmail } from '../config/guest.js';
import { resolveClientIp } from '../utils/clientIp.js';

const EMAIL_REGEX = /^[\w.-]+@([\w-]+\.)+[a-zA-Z0-9-]{2,}$/;
const FORGOT_PASSWORD_GENERIC_MESSAGE =
  'Jika email terdaftar, tautan pemulihan kata sandi telah dikirim ke email Anda. Silakan periksa kotak masuk.';
const RESEND_VERIFICATION_GENERIC_MESSAGE =
  'Jika pendaftaran Anda masih menunggu verifikasi, tautan verifikasi baru telah dikirim ke email Anda.';

function signAuthToken(user, expiresIn = process.env.JWT_EXPIRES_IN || '7d', extraClaims = {}) {
  return jwt.sign(
    { userId: user.id, role: user.role, authTime: Date.now(), ...extraClaims },
    getJwtSecret(),
    { expiresIn }
  );
}

function isValidPasswordFormat(password) {
  return (
    typeof password === 'string' &&
    password.length >= 8 &&
    password.length <= 128 &&
    /(?=.*[a-zA-Z])(?=.*[0-9])/.test(password)
  );
}

function hasUnsafeHtml(value) {
  return /[<>]/.test(value);
}

function serializeAuthUser(user, extras = {}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    hasPassword: Boolean(user.passwordHash),
    emailVerified: Boolean(user.emailVerifiedAt),
    ...extras
  };
}

export class AuthController {
  /**
   * UC-01: Register Akun Baru (mengantrekan verifikasi email sebelum membuat User & Wallet)
   */
  static async register(req, res) {
    try {
      const { name, email, password } = req.body;

      if (!name || !email || !password) {
        return res.status(400).json({ error: 'Nama, email, dan kata sandi wajib diisi' });
      }

      if (typeof name !== 'string') {
        return res.status(400).json({ error: 'Nama harus berupa teks' });
      }

      if (typeof email !== 'string') {
        return res.status(400).json({ error: 'Format email tidak valid' });
      }

      const trimmedName = name.trim();
      const normalizedEmail = email.trim().toLowerCase();

      if (!trimmedName) {
        return res.status(400).json({ error: 'Nama, email, dan kata sandi wajib diisi' });
      }

      if (trimmedName.length > 255) {
        return res.status(400).json({ error: 'Nama tidak boleh melebihi 255 karakter' });
      }

      if (hasUnsafeHtml(trimmedName)) {
        return res.status(400).json({ error: 'Nama tidak boleh mengandung karakter HTML atau skrip berbahaya' });
      }

      if (!EMAIL_REGEX.test(normalizedEmail)) {
        return res.status(400).json({ error: 'Format email tidak valid' });
      }

      if (typeof password !== 'string' || password.length > 128 || !isValidPasswordFormat(password)) {
        return res.status(400).json({
          error:
            typeof password === 'string' && password.length > 128
              ? 'Kata sandi tidak boleh melebihi 128 karakter'
              : 'Kata sandi minimal 8 karakter dan harus mengandung kombinasi huruf serta angka'
        });
      }

      if (isGuestEmail(normalizedEmail)) {
        return res.status(409).json({ error: 'Alamat email sudah terdaftar. Silakan login' });
      }

      const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existingUser) {
        return res.status(409).json({ error: 'Alamat email sudah terdaftar. Silakan login' });
      }

      const jwtSecret = getJwtSecret();

      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(password, salt);

      const { token } = await EmailVerificationService.createPendingSignup({
        name: trimmedName,
        email: normalizedEmail,
        passwordHash
      });

      try {
        await EmailDeliveryService.sendVerificationEmail({
          to: normalizedEmail,
          name: trimmedName,
          token
        });
      } catch (sendErr) {
        await EmailVerificationService.rollbackPendingSignup(normalizedEmail);
        throw sendErr;
      }

      return res.status(202).json({
        message: 'Tautan verifikasi telah dikirim ke email Anda. Silakan periksa kotak masuk untuk mengaktifkan akun.',
        requiresVerification: true,
        email: normalizedEmail
      });
    } catch (err) {
      if (err?.statusCode === 429) {
        if (err.retryAfterSeconds) {
          res.set('Retry-After', String(err.retryAfterSeconds));
        }
        return res.status(429).json({
          error: err.message,
          retryAfterSeconds: err.retryAfterSeconds
        });
      }
      console.error('[Register Error]', err);
      return res.status(500).json({ error: 'Terjadi kesalahan pada server' });
    }
  }

  /**
   * UC-01b: Verifikasi Email dan Aktifkan Akun + 5 Token Selamat Datang
   */
  static async verifyEmail(req, res) {
    try {
      const { token } = req.body;
      if (!token || typeof token !== 'string' || !token.trim()) {
        return res.status(400).json({ error: 'Token verifikasi tidak valid atau telah kedaluwarsa' });
      }

      const pending = await EmailVerificationService.consumeVerificationToken(token.trim());
      if (!pending) {
        return res.status(400).json({ error: 'Token verifikasi tidak valid atau telah kedaluwarsa' });
      }

      const existingUser = await prisma.user.findUnique({ where: { email: pending.email } });
      if (existingUser) {
        return res.status(409).json({ error: 'Alamat email sudah terdaftar. Silakan login' });
      }

      const result = await prisma.$transaction((tx) =>
        createVerifiedUserWithWelcomeGrant(tx, {
          name: pending.name,
          email: pending.email,
          passwordHash: pending.passwordHash,
          emailVerifiedAt: new Date()
        })
      );

      const authToken = signAuthToken(result.user);

      return res.status(200).json({
        message: 'Email berhasil diverifikasi. Selamat datang di Polaris Audio!',
        token: authToken,
        user: serializeAuthUser(result.user),
        wallet: {
          balance: result.wallet.balance
        }
      });
    } catch (err) {
      if (err?.code === 'P2002') {
        return res.status(409).json({ error: 'Alamat email sudah terdaftar. Silakan login' });
      }
      console.error('[Verify Email Error]', err);
      return res.status(500).json({ error: 'Gagal memverifikasi email' });
    }
  }

  /**
   * UC-01c: Kirim Ulang Tautan Verifikasi Email (dengan cooldown 60 detik)
   */
  static async resendVerification(req, res) {
    try {
      const { email } = req.body;
      if (!email || typeof email !== 'string') {
        return res.status(400).json({ error: 'Alamat email wajib diisi' });
      }

      const normalizedEmail = email.trim().toLowerCase();
      if (!EMAIL_REGEX.test(normalizedEmail)) {
        return res.status(400).json({ error: 'Format email tidak valid' });
      }

      const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existingUser || isGuestEmail(normalizedEmail)) {
        return res.status(200).json({
          message: RESEND_VERIFICATION_GENERIC_MESSAGE
        });
      }

      const rotated = await EmailVerificationService.rotateVerificationToken(normalizedEmail);
      if (rotated) {
        await EmailDeliveryService.sendVerificationEmail({
          to: normalizedEmail,
          name: rotated.name || 'Audio Engineer',
          token: rotated.token
        });
      }

      return res.status(200).json({
        message: RESEND_VERIFICATION_GENERIC_MESSAGE
      });
    } catch (err) {
      if (err?.statusCode === 429) {
        if (err.retryAfterSeconds) {
          res.set('Retry-After', String(err.retryAfterSeconds));
        }
        return res.status(429).json({
          error: err.message,
          retryAfterSeconds: err.retryAfterSeconds
        });
      }
      console.error('[Resend Verification Error]', err);
      return res.status(500).json({ error: 'Gagal mengirim ulang email verifikasi' });
    }
  }

  /**
   * UC-02: Login ke Sistem
   */
  static async login(req, res) {
    try {
      const { email, password, rememberMe } = req.body;

      if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Email dan kata sandi wajib diisi' });
      }

      const normalizedEmail = email.trim().toLowerCase();
      const clientIp = resolveClientIp(req);

      // Proteksi Brute-Force pada Login (scoped per email + client IP)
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

      // Reset counter percobaan gagal saat login berhasil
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

  /**
   * UC-04: Mengubah Profil
   */
  static async updateProfile(req, res) {
    try {
      const { name } = req.body;
      if (name === undefined || name === null) {
        return res.status(400).json({ error: 'Nama lengkap wajib diisi' });
      }

      if (typeof name !== 'string') {
        return res.status(400).json({ error: 'Nama lengkap harus berupa teks' });
      }

      if (!name.trim()) {
        return res.status(400).json({ error: 'Nama lengkap wajib diisi' });
      }

      if (name.length > 255) {
        return res.status(400).json({ error: 'Nama tidak boleh melebihi 255 karakter' });
      }

      if (/[<>]/.test(name) || /<[a-z/][\s\S]*>/i.test(name)) {
        return res.status(400).json({ error: 'Nama tidak boleh mengandung karakter HTML atau skrip berbahaya' });
      }

      const updated = await prisma.user.update({
        where: { id: req.user.id },
        data: { name: name.trim() }
      });

      return res.json({
        message: 'Profil berhasil diperbarui',
        user: { id: updated.id, name: updated.name, email: updated.email }
      });
    } catch (err) {
      console.error('[Update Profile Error]', err);
      return res.status(500).json({ error: 'Gagal memperbarui profil' });
    }
  }

  /**
   * UC-05: Mengubah Kata Sandi
   */
  static async changePassword(req, res) {
    try {
      const { currentPassword, newPassword, confirmPassword } = req.body;

      if (
        !currentPassword ||
        !newPassword ||
        !confirmPassword ||
        typeof currentPassword !== 'string' ||
        typeof newPassword !== 'string' ||
        typeof confirmPassword !== 'string'
      ) {
        return res.status(400).json({ error: 'Seluruh kolom kata sandi wajib diisi' });
      }

      if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'Konfirmasi kata sandi baru tidak cocok' });
      }

      if (currentPassword === newPassword) {
        return res.status(400).json({ error: 'Kata sandi baru tidak boleh sama dengan kata sandi lama demi alasan keamanan' });
      }

      if (!isValidPasswordFormat(newPassword)) {
        return res.status(400).json({
          error:
            newPassword.length > 128
              ? 'Kata sandi baru tidak boleh melebihi 128 karakter'
              : 'Kata sandi baru minimal 8 karakter dan mengandung kombinasi huruf serta angka'
        });
      }

      if (!req.user.passwordHash) {
        return res.status(400).json({
          error: 'Akun ini belum memiliki kata sandi lokal. Gunakan fitur Lupa Kata Sandi untuk membuat kata sandi baru.'
        });
      }

      const isMatch = await bcrypt.compare(currentPassword, req.user.passwordHash);
      if (!isMatch) {
        return res.status(400).json({ error: 'Kata sandi saat ini salah. Silakan coba lagi' });
      }

      const salt = await bcrypt.genSalt(10);
      const newHash = await bcrypt.hash(newPassword, salt);

      await prisma.user.update({
        where: { id: req.user.id },
        data: { passwordHash: newHash }
      });

      // Revokasi Seluruh Token JWT Pengguna Sebelumnya (Row 54 / UC-05)
      await TokenRevocationService.revokeUserTokens(req.user.id);

      return res.json({ message: 'Kata sandi berhasil diperbarui' });
    } catch (err) {
      console.error('[Change Password Error]', err);
      return res.status(500).json({ error: 'Gagal mengubah kata sandi' });
    }
  }

  /**
   * Sesi Tamu / Guest Session (Instant Studio Access terisolasi per pengunjung)
   */
  static async guestSession(req, res) {
    try {
      getJwtSecret();
      const guestEmail = createGuestEmail();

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

  /**
   * Mengambil data user yang sedang login saat ini
   */
  static async getMe(req, res) {
    const wallet = await prisma.wallet.findUnique({ where: { userId: req.user.id } });
    const isGuest = Boolean(req.user.isGuest || isGuestEmail(req.user.email));
    return res.json({
      user: serializeAuthUser(req.user, { isGuest }),
      wallet: {
        balance: wallet?.balance ?? 0
      }
    });
  }

  /**
   * UC-03: Lupa Kata Sandi (Permintaan Reset Token)
   */
  static async forgotPassword(req, res) {
    try {
      const { email } = req.body;
      if (!email || typeof email !== 'string') {
        return res.status(400).json({ error: 'Alamat email wajib diisi' });
      }

      const normalizedEmail = email.trim().toLowerCase();
      if (!EMAIL_REGEX.test(normalizedEmail)) {
        return res.status(400).json({ error: 'Format alamat email tidak valid' });
      }

      if (isGuestEmail(normalizedEmail)) {
        return res.json({
          message: FORGOT_PASSWORD_GENERIC_MESSAGE
        });
      }

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail }
      });

      if (!user) {
        // Konsisten dan aman (mencegah enumerasi akun)
        return res.json({
          message: FORGOT_PASSWORD_GENERIC_MESSAGE
        });
      }

      const canSendReset = await PasswordResetService.claimEmailCooldown(normalizedEmail);
      if (!canSendReset) {
        return res.json({
          message: FORGOT_PASSWORD_GENERIC_MESSAGE
        });
      }

      const { token } = await PasswordResetService.createResetToken(user);
      try {
        await EmailDeliveryService.sendPasswordResetEmail({
          to: user.email,
          name: user.name,
          token
        });
      } catch (sendErr) {
        await PasswordResetService.clearEmailCooldown(normalizedEmail);
        throw sendErr;
      }

      return res.json({
        message: FORGOT_PASSWORD_GENERIC_MESSAGE
      });
    } catch (err) {
      console.error('[Forgot Password Error]', err);
      return res.status(500).json({ error: 'Terjadi kesalahan saat memproses permintaan pemulihan kata sandi' });
    }
  }

  /**
   * UC-03: Reset Kata Sandi Baru
   */
  static async resetPassword(req, res) {
    try {
      const { token, newPassword, confirmPassword } = req.body;

      if (!token || typeof token !== 'string' || !token.trim()) {
        return res.status(400).json({ error: 'Token pemulihan tidak valid atau telah kedaluwarsa' });
      }

      const entry = await PasswordResetService.verifyResetToken(token.trim());
      if (!entry) {
        return res.status(400).json({ error: 'Token pemulihan tidak valid atau telah kedaluwarsa' });
      }

      if (!newPassword || typeof newPassword !== 'string') {
        return res.status(400).json({ error: 'Kata sandi baru wajib diisi' });
      }

      if (newPassword.length < 8 || !/(?=.*[a-zA-Z])(?=.*[0-9])/.test(newPassword)) {
        return res.status(400).json({
          error: 'Kata sandi baru minimal 8 karakter dan harus mengandung kombinasi huruf serta angka'
        });
      }

      if (newPassword.length > 128) {
        return res.status(400).json({
          error: 'Kata sandi baru tidak boleh melebihi 128 karakter'
        });
      }

      if (confirmPassword !== undefined && newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'Konfirmasi kata sandi baru tidak cocok' });
      }

      const user = await prisma.user.findUnique({
        where: { id: entry.userId }
      });

      if (!user) {
        return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
      }

      // Claim the single-use token atomically before mutating the password.
      const consumed = await PasswordResetService.consumeResetToken(token.trim());
      if (!consumed || consumed.userId !== user.id) {
        return res.status(400).json({ error: 'Token pemulihan tidak valid atau telah kedaluwarsa' });
      }

      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(newPassword, salt);

      const updateData = { passwordHash };
      if (!user.emailVerifiedAt) {
        updateData.emailVerifiedAt = new Date();
      }

      await prisma.user.update({
        where: { id: user.id },
        data: updateData
      });

      // Cabut seluruh sesi JWT sebelumnya
      await TokenRevocationService.revokeUserTokens(user.id);

      return res.json({ message: 'Kata sandi berhasil diperbarui' });
    } catch (err) {
      console.error('[Reset Password Error]', err);
      return res.status(500).json({ error: 'Gagal memperbarui kata sandi' });
    }
  }

  /**
   * Public provider availability discovery for login/register UI
   */
  static getAuthProviders(_req, res) {
    return res.json({
      googleEnabled: GoogleOAuthService.isConfigured(),
      ...TurnstileService.getPublicConfig()
    });
  }

  /**
   * Google OAuth 2.0 PKCE initiation
   */
  static async googleInit(_req, res) {
    try {
      const { url } = await GoogleOAuthService.createAuthorizationUrl();
      return res.redirect(302, url);
    } catch (err) {
      if (err?.statusCode === 503) {
        return res.status(503).json({ error: err.message });
      }
      console.error('[Google OAuth Init Error]', err);
      return res.status(500).json({ error: 'Gagal memulai autentikasi Google' });
    }
  }

  /**
   * Google OAuth 2.0 callback: verifies state/OIDC ID token, resolves/links user, and redirects with opaque code
   */
  static async googleCallback(req, res) {
    const appBaseUrl = GoogleOAuthService.getAppBaseUrl();
    const redirectError = (code) =>
      res.redirect(302, `${appBaseUrl}/login?oauthError=${encodeURIComponent(code)}`);

    try {
      if (req.query?.error) {
        const errorParam = String(req.query.error);
        const mapped = errorParam === 'access_denied' ? 'access_denied' : 'oauth_denied';
        return redirectError(mapped);
      }

      const profile = await GoogleOAuthService.verifyCallbackAndExtractProfile({
        code: req.query?.code,
        state: req.query?.state
      });

      const resolved = await GoogleOAuthService.resolveOrProvisionGoogleUser(profile);
      if (resolved.user.status === 'SUSPENDED') {
        return redirectError('suspended');
      }

      const exchangeCode = await GoogleOAuthService.createExchangeCode({
        userId: resolved.user.id
      });

      return res.redirect(
        302,
        `${appBaseUrl}/auth/google/callback?code=${encodeURIComponent(exchangeCode)}`
      );
    } catch (err) {
      const knownCodes = new Set([
        'invalid_state',
        'invalid_code',
        'unverified_email',
        'oauth_unconfigured'
      ]);
      const errorCode = knownCodes.has(err?.code) ? err.code : 'oauth_failed';
      console.error('[Google OAuth Callback Error]', err);
      return redirectError(errorCode);
    }
  }

  /**
   * Exchanges a single-use opaque OAuth handoff code for a Polaris JWT session
   */
  static async googleExchange(req, res) {
    try {
      const { code } = req.body;
      if (!code || typeof code !== 'string' || !code.trim()) {
        return res.status(400).json({ error: 'Kode pertukaran OAuth tidak valid atau telah kedaluwarsa' });
      }

      const claimed = await GoogleOAuthService.consumeExchangeCode(code.trim());
      if (!claimed?.userId) {
        return res.status(400).json({ error: 'Kode pertukaran OAuth tidak valid atau telah kedaluwarsa' });
      }

      const user = await prisma.user.findUnique({
        where: { id: claimed.userId },
        include: { wallet: true }
      });

      if (!user) {
        return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
      }

      if (user.status === 'SUSPENDED') {
        return res.status(403).json({
          error: 'Akun Anda telah ditangguhkan oleh administrator. Silakan hubungi tim dukungan.',
          reason: user.statusReason
        });
      }

      const token = signAuthToken(user);

      return res.json({
        message: 'Login Google berhasil',
        token,
        user: serializeAuthUser(user),
        wallet: {
          balance: user.wallet?.balance ?? 0
        }
      });
    } catch (err) {
      console.error('[Google OAuth Exchange Error]', err);
      return res.status(500).json({ error: 'Gagal menyelesaikan autentikasi Google' });
    }
  }
}
