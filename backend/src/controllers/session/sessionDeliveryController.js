import { SessionService } from '../../services/sessionService.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { pipeZipStreamToResponse } from '../../utils/zipStream.js';
import { sendSessionError } from './sessionErrorResponse.js';

/**
 * Return the signed audio URLs used by the Studio A/B player.
 * See UC-16.
 */
export async function getAudioSources(req, res) {
  try {
    const { id } = req.params;
    const result = await SessionService.getSessionAudioSources(id, req.user.id);
    return res.json(result);
  } catch (err) {
    console.error('[Get Audio Sources Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    const isForbidden = err.message?.includes('Akses ditolak');
    const status = err.statusCode || (isNotFound ? 404 : (isForbidden ? 403 : 500));
    return sendSessionError(res, err, status, 'Gagal mengambil URL audio sesi');
  }
}

/**
 * Stream the repaired stems as a ZIP and cancel the work if the client disconnects.
 * See UC-17.
 */
export async function downloadSession(req, res) {
  const cancellation = new AbortController();
  /** Cancel ZIP preparation when the HTTP response closes. */
  const abortDownload = () => cancellation.abort();
  // Stop ZIP preparation when the client disconnects.
  res.once('close', abortDownload);
  try {
    const { id } = req.params;
    const format = req.query?.format || 'auto';
    const { filename, stream, buffer } = await SessionService.downloadSessionRepairedZip(id, req.user.id, {
      stream: true, format, signal: cancellation.signal
    });
    // Close any stream created while the disconnect was being handled.
    if (cancellation.signal.aborted) {
      stream?.destroy();
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (stream) {
      return await pipeZipStreamToResponse(stream, res);
    }
    res.setHeader('Content-Length', buffer.length);
    return res.send(buffer);
  } catch (err) {
    if (cancellation.signal.aborted) return;
    console.error('[Download Session Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum melalui') || err.message?.includes('belum memiliki');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal mengunduh berkas perbaikan sesi');
  } finally {
    // Remove the listener after the response completes or fails.
    res.off('close', abortDownload);
  }
}

/**
 * Send the audit PDF and report the token charge in the response headers.
 * See UC-18.
 */
export async function downloadReport(req, res) {
  try {
    const { id } = req.params;
    const isAdmin = req.user?.role === 'ADMIN';
    const { filename, buffer } = await SessionService.generateSessionReportPdf(id, req.user.id, isAdmin);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    // Expose the token charge to the client because the response body is a PDF.
    res.setHeader('X-Tokens-Charged', isAdmin ? '0' : String(TOKEN_PRICING.PDF_REPORT));
    return res.send(buffer);
  } catch (err) {
    console.error('[Download Report Error]', err);
    const isNotFound = err.message === 'Sesi tidak ditemukan';
    const isForbidden = err.message?.includes('Akses ditolak');
    const isBadRequest = err.message?.includes('belum memiliki') || err.message?.includes('belum melalui');
    const status = err.statusCode || (isForbidden ? 403 : (isNotFound ? 404 : (isBadRequest ? 400 : 500)));
    return sendSessionError(res, err, status, 'Gagal mengunduh laporan diagnostik sesi');
  }
}
