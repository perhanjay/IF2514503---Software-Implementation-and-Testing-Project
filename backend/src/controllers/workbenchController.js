import { WorkbenchService } from '../services/workbenchService.js';
import { pipeZipStreamToResponse } from '../utils/zipStream.js';

/** Convert Workbench service errors into the endpoint's JSON error response. */
function handleError(res, err, fallbackMsg) {
  const status = err.statusCode || 500;
  if (status >= 500) {
    console.error('[Workbench Error]', err);
  }
  const message =
    process.env.NODE_ENV === 'production' && status >= 500
      ? fallbackMsg
      : (err.message || fallbackMsg);
  return res.status(status).json({ error: message });
}

export class WorkbenchController {
  /** Issue a presigned URL for a Workbench audio upload. */
  static async initUpload(req, res) {
    try {
      const result = await WorkbenchService.initUpload(req.user.id, req.body || {});
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err, 'Gagal menginisialisasi unggahan audio workbench');
    }
  }

  /** Start an AI stem separation job from an uploaded source. */
  static async separate(req, res) {
    try {
      const result = await WorkbenchService.startSeparation(req.user.id, req.file, req.body || {});
      return res.status(202).json(result);
    } catch (err) {
      return handleError(res, err, 'Gagal memulai pemisahan stem audio');
    }
  }

  /** Return separation progress and the resulting stem links when ready. */
  static async getJobStatus(req, res) {
    try {
      const { jobId } = req.params;
      const result = await WorkbenchService.getJobStatus(jobId, req.user.id);
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err, 'Gagal memuat status pekerjaan workbench');
    }
  }

  /** Forward the selected source, regions, and fade settings to the Asset Splitter. */
  static async split(req, res) {
    try {
      const { jobId, stemName, regions, fadeMs, sourceStorageKey, fileName } = req.body || {};
      const result = await WorkbenchService.splitAudio({
        userId: req.user.id,
        file: req.file,
        sourceStorageKey,
        fileName,
        jobId,
        stemName,
        regions,
        fadeMs
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err, 'Gagal memecah segmen audio');
    }
  }

  /** Send the split assets together as a ZIP. */
  static async downloadSplitZip(req, res) {
    try {
      const { splitId } = req.params;
      const { format } = req.query || {};
      const { filename, stream, buffer } = await WorkbenchService.downloadSplitZip(splitId, req.user.id, format, { stream: true });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      if (stream) {
        return await pipeZipStreamToResponse(stream, res);
      }
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (err) {
      return handleError(res, err, 'Gagal mengunduh arsip ZIP aset audio');
    }
  }

  /** Send the separated stems together as a ZIP. */
  static async downloadZip(req, res) {
    try {
      const { jobId } = req.params;
      const { format } = req.query || {};
      const { filename, stream, buffer } = await WorkbenchService.downloadJobZip(jobId, req.user.id, format, { stream: true });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      if (stream) {
        return await pipeZipStreamToResponse(stream, res);
      }
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (err) {
      return handleError(res, err, 'Gagal mengunduh arsip ZIP stem');
    }
  }

  /** Send one separated stem in the requested format. */
  static async downloadStem(req, res) {
    try {
      const { jobId, stemName } = req.params;
      const { format } = req.query || {};
      const { filename, mimeType, buffer } = await WorkbenchService.downloadJobStem(
        jobId,
        req.user.id,
        stemName,
        format
      );
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (err) {
      return handleError(res, err, 'Gagal mengunduh stem audio');
    }
  }

  /** Export a Workbench storage object in the requested format. */
  static async exportObject(req, res) {
    try {
      const { storageKey, format, sourceTargetFormat, sourceBitrateKbps, fileName } = req.query || {};
      const { filename, mimeType, buffer } = await WorkbenchService.exportStorageObject(req.user.id, {
        storageKey,
        format,
        sourceTargetFormat,
        sourceBitrateKbps,
        fileName
      });
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (err) {
      return handleError(res, err, 'Gagal mengekspor berkas audio');
    }
  }

  /** Send selected separated stems to a new Studio session. */
  static async sendToSession(req, res) {
    try {
      const { jobId } = req.params;
      const { title, stemNames } = req.body || {};
      const result = await WorkbenchService.sendJobToSession(jobId, req.user.id, {
        title,
        stemNames
      });
      return res.status(201).json(result);
    } catch (err) {
      return handleError(res, err, 'Gagal mengirim stem ke Studio Workspace');
    }
  }
}
