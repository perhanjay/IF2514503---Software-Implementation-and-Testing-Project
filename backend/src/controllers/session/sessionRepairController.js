import { SessionService, isValidUuid } from '../../services/sessionService.js';
import { sendSessionError } from './sessionErrorResponse.js';

/**
 * Queue automatic repair or return the already completed result.
 * See UC-14.
 */
export async function repairAuto(req, res) {
  try {
    const { id } = req.params;
    const result = await SessionService.repairSession(id, req.user.id, 'AUTO');
    // Return an already completed repair as an immediate success instead of another queued job.
    if (result?.isIdempotent) {
      return res.status(200).json({
        message: 'Sesi audio telah diperbaiki sebelumnya',
        ...result
      });
    }
    return res.status(202).json({
      message: 'Perbaikan otomatis DSP sesi sedang diproses di latar belakang',
      ...result
    });
  } catch (err) {
    console.error('[Repair Auto Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum memiliki') ||
                         err.message?.includes('tidak valid') ||
                         err.message?.includes('terlebih dahulu') ||
                         err.message?.includes('kedaluwarsa');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal mengeksekusi perbaikan otomatis');
  }
}

/**
 * Validate the requested DSP settings before queuing a custom repair.
 * See UC-15.
 */
export async function repairCustom(req, res) {
  try {
    const { id } = req.params;
    const { customSettings } = req.body || {};

    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }

    if (
      !customSettings ||
      typeof customSettings !== 'object' ||
      Array.isArray(customSettings) ||
      Object.keys(customSettings).length === 0
    ) {
      return res.status(400).json({
        error: 'Konfigurasi perbaikan kustom (customSettings) wajib disertakan'
      });
    }

    const result = await SessionService.repairSession(id, req.user.id, 'CUSTOM', customSettings);
    return res.status(202).json({
      message: 'Perbaikan kustom DSP sesi sedang diproses di latar belakang',
      ...result
    });
  } catch (err) {
    console.error('[Repair Custom Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum memiliki') ||
                         err.message?.includes('tidak valid') ||
                         err.message?.includes('terlebih dahulu') ||
                         err.message?.includes('kedaluwarsa');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal mengeksekusi perbaikan kustom');
  }
}
