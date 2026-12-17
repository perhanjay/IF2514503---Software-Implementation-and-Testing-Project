import { SessionService, isValidUuid } from '../../services/sessionService.js';
import { sendSessionError } from './sessionErrorResponse.js';

/** List the multitrack sessions owned by the signed-in user. */
export async function listSessions(req, res) {
  try {
    const sessions = await SessionService.getUserSessions(req.user.id);
    return res.json({ sessions });
  } catch (err) {
    console.error('[List Sessions Error]', err);
    return sendSessionError(res, err, 500, 'Gagal memuat daftar sesi');
  }
}

/** Return the details of a session that the caller may access. */
export async function getDetails(req, res) {
  try {
    const { id } = req.params;
    const isAdmin = req.user?.role === 'ADMIN';
    const session = await SessionService.getSessionDetails(id, req.user.id, isAdmin);
    if (!session) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    return res.json({ ...session, session });
  } catch (err) {
    console.error('[Get Session Details Error]', err);
    return sendSessionError(res, err, 500, 'Gagal memuat detail sesi');
  }
}

/** Return the current Studio job state so the client can resume polling. */
export async function getJobStatus(req, res) {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    const isAdmin = req.user?.role === 'ADMIN';
    const status = await SessionService.getSessionJobStatus(id, req.user.id, isAdmin);
    return res.json(status);
  } catch (err) {
    console.error('[Get Session Job Status Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan' || err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : 500));
    return sendSessionError(res, err, status, 'Gagal mengambil status pemrosesan sesi');
  }
}

/** Validate and save a new session title. */
export async function updateTitle(req, res) {
  try {
    const { id } = req.params;
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Judul sesi tidak boleh kosong' });
    }
    const session = await SessionService.updateSessionTitle(id, req.user.id, title);
    return res.json({
      message: 'Judul sesi berhasil diperbarui',
      session
    });
  } catch (err) {
    console.error('[Update Session Title Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    return sendSessionError(res, err, isNotFound ? 404 : 400, 'Gagal mengubah judul sesi');
  }
}

/** Delete a session owned by the caller. */
export async function deleteSession(req, res) {
  try {
    const { id } = req.params;
    await SessionService.deleteSession(id, req.user.id);
    return res.json({ message: 'Sesi berhasil dihapus' });
  } catch (err) {
    console.error('[Delete Session Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    return sendSessionError(res, err, err.statusCode || (isNotFound ? 404 : 500), 'Gagal menghapus sesi');
  }
}
