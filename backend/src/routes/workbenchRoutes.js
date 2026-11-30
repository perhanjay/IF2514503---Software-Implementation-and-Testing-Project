import { Router } from 'express';
import { WorkbenchController } from '../controllers/workbenchController.js';
import { authenticate, requireAudioEngineer } from '../middlewares/auth.js';
import { createDiskUploadMiddleware } from '../middlewares/upload.js';

const router = Router();

const uploadSingleAudio = createDiskUploadMiddleware({
  mode: 'single',
  fieldName: 'audio',
  maxFiles: 1,
  maxFileSizeBytes: 100 * 1024 * 1024,
  maxTotalSizeBytes: 100 * 1024 * 1024,
  fileCountErrorMessage: 'Hanya satu berkas audio yang diizinkan per permintaan',
  fileSizeErrorMessage: 'Ukuran berkas melebihi batas maksimal 100 MB',
  totalSizeErrorMessage: 'Ukuran berkas melebihi batas maksimal 100 MB'
});

router.use(authenticate, requireAudioEngineer);

router.post('/upload-init', WorkbenchController.initUpload);
router.post('/separate', uploadSingleAudio, WorkbenchController.separate);
router.get('/jobs/:jobId', WorkbenchController.getJobStatus);
router.get('/jobs/:jobId/download-zip', WorkbenchController.downloadZip);
router.get('/jobs/:jobId/stems/:stemName/download', WorkbenchController.downloadStem);
router.post('/jobs/:jobId/send-to-session', WorkbenchController.sendToSession);
router.post('/split', uploadSingleAudio, WorkbenchController.split);
router.get('/splits/:splitId/download-zip', WorkbenchController.downloadSplitZip);
router.get('/export', WorkbenchController.exportObject);

export default router;
