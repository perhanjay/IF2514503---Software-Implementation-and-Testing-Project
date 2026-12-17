import { SessionService, isValidUuid } from '../../services/sessionService.js';
import { sendSessionError } from './sessionErrorResponse.js';

/**
 * Start instrument classification and microphone pairing in the background.
 * See UC-12.
 */
export async function classifySession(req, res) {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    const result = await SessionService.classifySession(id, req.user.id);
    return res.status(202).json({
      message: 'Klasifikasi instrumen AI sedang diproses di latar belakang',
      ...result
    });
  } catch (err) {
    console.error('[Classify Session Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum memiliki');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal menjalankan klasifikasi AI');
  }
}

/**
 * Apply the user's manual instrument label to a track.
 * See UC-12, FR-2.3.
 */
export async function updateTrackLabel(req, res) {
  try {
    const { id, trackId } = req.params;
    const { label } = req.body;
    if (!label) {
      return res.status(400).json({ error: 'Label instrumen baru wajib ditentukan' });
    }

    const updatedTrack = await SessionService.updateTrackLabel(trackId, label, req.user.id, id);
    return res.json({
      message: 'Label instrumen berhasil diperbarui',
      track: updatedTrack
    });
  } catch (err) {
    console.error('[Update Label Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : 500));
    return sendSessionError(res, err, status, 'Gagal memperbarui label instrumen');
  }
}

/**
 * Validate the selected session and tracks before creating a microphone pair.
 * See UC-12.
 */
export async function createPair(req, res) {
  try {
    const { id } = req.params;
    const { trackAId, trackBId, pairType } = req.body || {};

    if (!trackAId || !trackBId) {
      return res.status(400).json({ error: 'ID kedua trek wajib ditentukan untuk berpasangan' });
    }

    if (trackAId === trackBId) {
      return res.status(400).json({ error: 'Trek tidak dapat dipasangkan dengan dirinya sendiri' });
    }

    // Allow only pair types that the Studio pairing workflow recognizes.
    const VALID_PAIR_TYPES = ['MIC_PAIR', 'STEREO_SPLIT', 'BASS_DI_MIC', 'DRUM_TOP_BOTTOM'];
    if (pairType && !VALID_PAIR_TYPES.includes(pairType)) {
      return res.status(400).json({ error: 'Tipe pasangan instrumen tidak valid' });
    }

    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }

    if (!isValidUuid(trackAId) || !isValidUuid(trackBId)) {
      return res.status(400).json({ error: 'Trek yang dipilih bukan bagian dari sesi ini' });
    }

    const pair = await SessionService.createTrackPair(id, trackAId, trackBId, pairType || 'MIC_PAIR', req.user.id);
    return res.status(201).json({
      message: 'Pasangan trek mikrofon berhasil dibuat',
      pair
    });
  } catch (err) {
    console.error('[Create Pair Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('bukan bagian dari sesi') ||
                         err.message?.includes('dirinya sendiri') ||
                         err.message?.includes('tidak valid') ||
                         err.message?.includes('wajib ditentukan');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal membuat pasangan trek');
  }
}

/**
 * Remove an existing pair from the session.
 * See UC-12.
 */
export async function deletePair(req, res) {
  try {
    const { id, pairId } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    if (!isValidUuid(pairId)) {
      return res.status(404).json({ error: 'Pasangan trek tidak ditemukan' });
    }
    await SessionService.deleteTrackPair(pairId, req.user.id, id);
    return res.json({ message: 'Pasangan trek berhasil dilepas (unpaired)' });
  } catch (err) {
    console.error('[Delete Pair Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : 500));
    return sendSessionError(res, err, status, 'Gagal melepas pasangan trek');
  }
}

/**
 * Confirm the track labels and pairs so the session can move to diagnosis.
 * See UC-12.
 */
export async function finalizeClassification(req, res) {
  try {
    const { id } = req.params;
    const resultSession = await SessionService.finalizeClassification(id, req.user.id);
    return res.json({
      message: 'Konfigurasi trek dan pasangan berhasil dikunci. Siap untuk analisis DSP.',
      session: resultSession
    });
  } catch (err) {
    console.error('[Finalize Error]', err);
    const isNotFound = err.message?.includes('tidak ditemukan');
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : 500));
    return sendSessionError(res, err, status, 'Gagal mengonfirmasi klasifikasi');
  }
}
