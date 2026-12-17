import bcrypt from 'bcryptjs';
import prisma from '../../config/prisma.js';
import TokenRevocationService from '../../services/tokenRevocationService.js';
import PasswordResetService from '../../services/passwordResetService.js';
import { EmailDeliveryService } from '../../services/emailDeliveryService.js';
import { isGuestEmail } from '../../config/guest.js';
import { EMAIL_REGEX, isValidPasswordFormat } from './authValidation.js';

const FORGOT_PASSWORD_GENERIC_MESSAGE =
  'Jika email terdaftar, tautan pemulihan kata sandi telah dikirim ke email Anda. Silakan periksa kotak masuk.';

/**
 * Verify the current password, save the new hash, and revoke older sessions.
 * See UC-05.
 */
export async function changePassword(req, res) {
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

    // Revoke sessions issued before the password change.
    await TokenRevocationService.revokeUserTokens(req.user.id);

    return res.json({ message: 'Kata sandi berhasil diperbarui' });
  } catch (err) {
    console.error('[Change Password Error]', err);
    return res.status(500).json({ error: 'Gagal mengubah kata sandi' });
  }
}

/**
 * Request a reset link without revealing whether the email belongs to an account.
 * See UC-03.
 */
export async function forgotPassword(req, res) {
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
      // Return the same message for an unknown email.
      return res.json({
        message: FORGOT_PASSWORD_GENERIC_MESSAGE
      });
    }

    // Reserve the email cooldown before issuing another recovery link.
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
      // Release the cooldown when the message could not be sent.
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
 * Use a single-use reset token to set a new password and revoke older sessions.
 * See UC-03.
 */
export async function resetPassword(req, res) {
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

    // Revoke sessions issued before the password reset.
    await TokenRevocationService.revokeUserTokens(user.id);

    return res.json({ message: 'Kata sandi berhasil diperbarui' });
  } catch (err) {
    console.error('[Reset Password Error]', err);
    return res.status(500).json({ error: 'Gagal memperbarui kata sandi' });
  }
}
