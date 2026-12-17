import prisma from '../../config/prisma.js';
import { isGuestEmail } from '../../config/guest.js';
import { serializeAuthUser } from './authSessionPayload.js';

/**
 * Validate and update the signed-in user's display name.
 * See UC-04.
 */
export async function updateProfile(req, res) {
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

    // Update only the display name and return the public profile fields.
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

/** Return the signed-in user's public profile, guest flag, and token balance. */
export async function getMe(req, res) {
  const wallet = await prisma.wallet.findUnique({ where: { userId: req.user.id } });
  const isGuest = Boolean(req.user.isGuest || isGuestEmail(req.user.email));
  return res.json({
    user: serializeAuthUser(req.user, { isGuest }),
    wallet: {
      balance: wallet?.balance ?? 0
    }
  });
}
