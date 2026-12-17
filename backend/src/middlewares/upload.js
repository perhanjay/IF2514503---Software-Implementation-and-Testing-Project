import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Transform } from 'stream';
import multer from 'multer';

export const UPLOAD_TEMP_DIR = path.join(os.tmpdir(), 'polaris-uploads');
const UPLOAD_BYTES_SYM = Symbol('polarisUploadCumulativeBytes');
const UPLOAD_PATHS_SYM = Symbol('polarisUploadPaths');

/**
 * Best-effort asynchronous deletion of temporary files created by Multer diskStorage or ZIP extraction.
 */
export async function cleanupUploadedFiles(target) {
  if (!target) return;
  // Normalize the file input before scheduling temporary file deletions.
  const files = [];
  if (Array.isArray(target)) {
    files.push(...target);
  } else if (typeof target === 'object') {
    if (target.file) files.push(target.file);
    if (Array.isArray(target.files)) files.push(...target.files);
    if (Array.isArray(target[UPLOAD_PATHS_SYM])) {
      for (const trackedPath of target[UPLOAD_PATHS_SYM]) {
        files.push({ path: trackedPath });
      }
    }
    if (!target.file && !target.files && !target[UPLOAD_PATHS_SYM] && target.path) {
      files.push(target);
    }
  }

  const uniquePaths = new Set(
    files
      .map((f) => (typeof f === 'string' ? f : f?.path))
      .filter((p) => typeof p === 'string' && p.length > 0)
  );

  await Promise.all(
    [...uniquePaths].map((filePath) => fs.unlink(filePath).catch(() => {}))
  );
}

/**
 * Custom bounded disk storage that tracks cumulative bytes across all files in a request
 * as chunks arrive, aborting immediately before excessive temp disk space is consumed.
 */
function createBoundedDiskStorage(maxTotalSizeBytes, totalSizeErrorMessage) {
  return {
    /** Stream a multipart file to disk while applying per-request size limits. */
    _handleFile(req, file, cb) {
      try {
        fsSync.mkdirSync(UPLOAD_TEMP_DIR, { recursive: true });
      } catch (dirErr) {
        return cb(dirErr);
      }

      const filename = `${Date.now()}-${crypto.randomUUID()}.upload`;
      const finalPath = path.join(UPLOAD_TEMP_DIR, filename);
      if (!Array.isArray(req[UPLOAD_PATHS_SYM])) {
        req[UPLOAD_PATHS_SYM] = [];
      }
      req[UPLOAD_PATHS_SYM].push(finalPath);
      if (typeof req[UPLOAD_BYTES_SYM] !== 'number') {
        req[UPLOAD_BYTES_SYM] = 0;
      }

      const outStream = fsSync.createWriteStream(finalPath);
      let fileSize = 0;
      let aborted = false;

      /** Remove a partial upload before reporting the stream error to Multer. */
      const failAndCleanup = (err) => {
        if (aborted) return;
        aborted = true;
        file.stream.unpipe(byteLimiter);
        byteLimiter.unpipe(outStream);
        outStream.destroy();
        fs.unlink(finalPath).catch(() => {});
        cb(err);
      };

      const byteLimiter = new Transform({
        /** Count incoming bytes and pass accepted chunks to the temporary file. */
        transform(chunk, _encoding, done) {
          fileSize += chunk.length;
          req[UPLOAD_BYTES_SYM] += chunk.length;
          if (maxTotalSizeBytes && req[UPLOAD_BYTES_SYM] > maxTotalSizeBytes) {
            const limitErr = new Error(totalSizeErrorMessage);
            limitErr.code = 'LIMIT_TOTAL_SIZE';
            limitErr.statusCode = 400;
            done(limitErr);
            return;
          }
          done(null, chunk);
        }
      });

      file.stream.on('error', failAndCleanup);
      byteLimiter.on('error', failAndCleanup);
      outStream.on('error', failAndCleanup);
      outStream.on('finish', () => {
        if (aborted) return;
        cb(null, {
          destination: UPLOAD_TEMP_DIR,
          filename,
          path: finalPath,
          size: fileSize
        });
      });

      // Count the bytes before they reach disk so the aggregate upload limit is applied while
      // streaming.
      file.stream.pipe(byteLimiter).pipe(outStream);
    },

    /** Remove a file from temporary upload storage and clear its metadata. */
    _removeFile(_req, file, cb) {
      const targetPath = file?.path;
      if (!targetPath) return cb(null);
      fs.unlink(targetPath).then(() => cb(null), (err) => cb(err?.code === 'ENOENT' ? null : err));
    }
  };
}

/**
 * Builds an Express upload middleware backed by streaming-bounded disk storage and guaranteed cleanup.
 */
export function createDiskUploadMiddleware({
  mode = 'array',
  fieldName = 'files',
  maxFiles = 50,
  maxFileSizeBytes = 250 * 1024 * 1024,
  maxTotalSizeBytes = 500 * 1024 * 1024,
  fileCountErrorMessage = 'Maksimal 50 berkas audio per sesi',
  fileSizeErrorMessage = 'Ukuran berkas melebihi batas maksimal',
  totalSizeErrorMessage = 'Total ukuran unggahan melebihi batas maksimal'
}) {
  const uploader = multer({
    storage: createBoundedDiskStorage(maxTotalSizeBytes, totalSizeErrorMessage),
    limits: {
      fileSize: maxFileSizeBytes,
      files: maxFiles
    }
  });

  const invokeMulter =
    mode === 'single' ? uploader.single(fieldName) : uploader.array(fieldName, maxFiles);

  return (req, res, next) => {
    const contentLength = Number(req.headers?.['content-length']);
    // Reject obvious multi-part over-limit payloads up front before streaming to disk
    const multipartOverheadAllowance = 4 * 1024 * 1024;
    if (
      maxTotalSizeBytes &&
      Number.isFinite(contentLength) &&
      contentLength > maxTotalSizeBytes + multipartOverheadAllowance
    ) {
      return res.status(400).json({ error: totalSizeErrorMessage });
    }

    let cleaned = false;
    /** Remove request-owned upload files when the response ends. */
    const runCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      cleanupUploadedFiles(req).catch(() => {});
    };

    res.once('finish', runCleanup);
    res.once('close', runCleanup);

    invokeMulter(req, res, async (err) => {
      if (err) {
        await cleanupUploadedFiles(req);
        if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
          return res.status(400).json({ error: fileCountErrorMessage });
        }
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: fileSizeErrorMessage });
        }
        if (err.code === 'LIMIT_TOTAL_SIZE') {
          return res.status(400).json({ error: totalSizeErrorMessage });
        }
        return res.status(400).json({ error: err.message || 'Gagal memproses unggahan berkas' });
      }

      const uploadedList = req.file ? [req.file] : (Array.isArray(req.files) ? req.files : []);
      if (mode !== 'single' && uploadedList.length > maxFiles) {
        await cleanupUploadedFiles(req);
        return res.status(400).json({ error: fileCountErrorMessage });
      }

      const totalBytes = uploadedList.reduce((acc, item) => acc + (Number(item?.size) || 0), 0);
      if (maxTotalSizeBytes && totalBytes > maxTotalSizeBytes) {
        await cleanupUploadedFiles(req);
        return res.status(400).json({ error: totalSizeErrorMessage });
      }

      return next();
    });
  };
}
