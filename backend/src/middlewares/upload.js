import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import multer from 'multer';

export const UPLOAD_TEMP_DIR = path.join(os.tmpdir(), 'polaris-uploads');

/**
 * Best-effort asynchronous deletion of temporary files created by Multer diskStorage.
 */
export async function cleanupUploadedFiles(target) {
  if (!target) return;
  const files = [];
  if (Array.isArray(target)) {
    files.push(...target);
  } else if (typeof target === 'object') {
    if (target.file) files.push(target.file);
    if (Array.isArray(target.files)) files.push(...target.files);
    if (!target.file && !target.files && target.path) files.push(target);
  }

  await Promise.all(
    files
      .map((f) => f?.path)
      .filter((p) => typeof p === 'string' && p.length > 0)
      .map((filePath) => fs.unlink(filePath).catch(() => {}))
  );
}

const diskStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      fsSync.mkdirSync(UPLOAD_TEMP_DIR, { recursive: true });
      cb(null, UPLOAD_TEMP_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, _file, cb) => {
    cb(null, `${Date.now()}-${crypto.randomUUID()}.upload`);
  }
});

/**
 * Builds an Express upload middleware backed by bounded disk storage and automatic temp-file cleanup.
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
    storage: diskStorage,
    limits: {
      fileSize: maxFileSizeBytes,
      files: maxFiles
    }
  });

  const invokeMulter =
    mode === 'single' ? uploader.single(fieldName) : uploader.array(fieldName, maxFiles);

  return (req, res, next) => {
    let cleaned = false;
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
