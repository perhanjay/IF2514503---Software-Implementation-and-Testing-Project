import bcrypt from 'bcryptjs';
import prisma from '../../config/prisma.js';
import { getJwtSecret } from '../../config/jwt.js';
import { EmailDeliveryService } from '../../services/emailDeliveryService.js';
import { EmailVerificationService } from '../../services/emailVerificationService.js';
import { createVerifiedUserWithWelcomeGrant } from '../../services/verifiedUserService.js';
import { isGuestEmail } from '../../config/guest.js';
import { EMAIL_REGEX, isValidPasswordFormat } from './authValidation.js';
import { signAuthToken, serializeAuthUser } from './authSessionPayload.js';

const RESEND_VERIFICATION_GENERIC_MESSAGE =
  'Jika pendaftaran Anda masih menunggu verifikasi, tautan verifikasi baru telah dikirim ke email Anda.';

/** Detect angle brackets that are disallowed in a registration name. */
function hasUnsafeHtml(value) {
  return /[<>]/.test(value);
}

/**
 * Validate a signup request and send a verification link before creating the account.
 * See UC-01.
 */
export async function register(req, res) {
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

    getJwtSecret();

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Store the signup first so the email link has a pending account to confirm.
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
      // Clear the pending state if email delivery fails.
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
 * Activate a pending signup and grant the welcome tokens in the account transaction.
 * See UC-01b.
 */
export async function verifyEmail(req, res) {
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

    // Create the verified account, wallet, and welcome grant together.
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
 * Rotate and resend a pending verification link without exposing account existence.
 * See UC-01c.
 */
export async function resendVerification(req, res) {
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
    // | isGuestEmail(normalizedEmail)) {|Keep the resend response the same whether a verification
    // link can be sent or not.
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
