import { SessionService, isValidUuid } from '../../services/sessionService.js';
import { sendSessionError } from './sessionErrorResponse.js';

/**
 * Queue a DSP scan and return its initial job status.
 * See UC-13.
 */
export async function diagnoseSession(req, res) {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    const result = await SessionService.diagnoseSession(id, req.user.id);
    return res.status(202).json({
      message: 'Pemindaian diagnostik DSP sedang diproses di latar belakang',
      ...result
    });
  } catch (err) {
    console.error('[Diagnose Session Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum memiliki');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal menjalankan diagnostik DSP');
  }
}

/**
 * Return a session's saved diagnostics to its owner or an administrator.
 * See UC-13.
 */
export async function getDiagnostics(req, res) {
  try {
    const { id } = req.params;
    const isAdmin = req.user?.role === 'ADMIN';
    const result = await SessionService.getSessionDiagnostics(id, req.user.id, isAdmin);
    return res.json(result);
  } catch (err) {
    console.error('[Get Diagnostics Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan' || err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : 500));
    return sendSessionError(res, err, status, 'Gagal mengambil data diagnostik sesi');
  }
}
