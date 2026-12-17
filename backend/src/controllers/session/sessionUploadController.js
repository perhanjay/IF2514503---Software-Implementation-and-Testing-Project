import { SessionService } from '../../services/sessionService.js';
import { sendSessionError } from './sessionErrorResponse.js';

/**
 * Validate the file list and issue presigned URLs for the staged upload.
 * See UC-10.
 */
export async function initUpload(req, res) {
  try {
    const { title, files } = req.body;
    if (!files || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Daftar berkas file audio wajib disertakan' });
    }

    const result = await SessionService.initSession(req.user.id, title, files);
    return res.status(201).json(result);
  } catch (err) {
    console.error('[Init Upload Error]', err);
    return sendSessionError(res, err, err.statusCode || 500, 'Gagal menginisialisasi sesi upload');
  }
}

/**
 * Finalize a session after its files have been uploaded to staging storage.
 * See UC-10.
 */
export async function completeUpload(req, res) {
  try {
    const { id } = req.params;
    const result = await SessionService.completeUpload(id, req.user.id);
    return res.status(200).json(result);
  } catch (err) {
    console.error('[Complete Upload Error]', err);
    return sendSessionError(res, err, err.statusCode || 500, 'Gagal menyelesaikan unggahan sesi');
  }
}

/**
 * Accept multitrack files or a ZIP archive from a multipart request.
 * See UC-10.
 */
export async function uploadDirect(req, res) {
  try {
    const files = req.files;
    const { title } = req.body;

    if (!files || files.length === 0) {
      return res.status(400).json({ error: 'Pilih minimal satu berkas audio (WAV/FLAC/ZIP)' });
    }

    const result = await SessionService.uploadDirect(req.user.id, title, files);
    return res.status(201).json({
      message: 'Berkas multitrack berhasil diunggah dan disimpan ke MinIO S3',
      ...result
    });
  } catch (err) {
    console.error('[Upload Direct Error]', err);
    // Give archive parsing errors a consistent user-facing message.
    const isZipParseError = err.message?.includes('ADM-ZIP') || err.message?.includes('Invalid or unsupported zip format');
    const isClientError = err.statusCode === 400 ||
      err.message?.includes('tidak didukung') ||
      err.message?.includes('rusak atau korup') ||
      err.message?.includes('tidak memuat berkas audio') ||
      err.message?.includes('Maksimal 50') ||
      err.message?.includes('minimal satu berkas') ||
      isZipParseError;
    const status = isClientError ? 400 : (err.statusCode || 500);
    const errorMessage = isZipParseError
      ? 'Arsip ZIP tidak memuat berkas audio yang didukung'
      : (err.message || 'Gagal mengunggah berkas sesi');
    return sendSessionError(res, { message: errorMessage }, status, 'Gagal mengunggah berkas sesi');
  }
}

/**
 * Run integrity and alignment checks on the uploaded audio.
 * See UC-11.
 */
export async function verifySession(req, res) {
  try {
    const { id } = req.params;
    const result = await SessionService.verifySession(id, req.user.id);
    return res.json(result);
  } catch (err) {
    console.error('[Verify Session Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 400 : 400));
    return sendSessionError(res, err, status, 'Gagal memverifikasi sesi');
  }
}
