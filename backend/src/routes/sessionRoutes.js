import { Router } from 'express';
import { SessionController } from '../controllers/sessionController.js';
import { authenticate, requireAudioEngineer } from '../middlewares/auth.js';
import { createDiskUploadMiddleware } from '../middlewares/upload.js';

const router = Router();
const uploadFilesMiddleware = createDiskUploadMiddleware({
  mode: 'array',
  fieldName: 'files',
  maxFiles: 50,
  maxFileSizeBytes: 250 * 1024 * 1024,
  maxTotalSizeBytes: 500 * 1024 * 1024,
  fileCountErrorMessage: 'Maksimal 50 berkas audio per sesi',
  fileSizeErrorMessage: 'Ukuran berkas melebihi batas maksimal 250 MB',
  totalSizeErrorMessage: 'Total ukuran unggahan melebihi batas maksimal 500 MB'
});

router.use(authenticate);

router.get('/', SessionController.listSessions);
router.get('/:id', SessionController.getDetails);
router.get('/:id/job-status', SessionController.getJobStatus);
router.patch('/:id/title', requireAudioEngineer, SessionController.updateTitle);
router.delete('/:id', requireAudioEngineer, SessionController.deleteSession);
router.post('/upload-init', requireAudioEngineer, SessionController.initUpload);
router.post('/upload-direct', requireAudioEngineer, uploadFilesMiddleware, SessionController.uploadDirect);
router.post('/:id/complete-upload', requireAudioEngineer, SessionController.completeUpload);
router.post('/:id/verify-integrity', requireAudioEngineer, SessionController.verifySession);

// UC-12: AI Instrument Classification & Multi-Mic Pairing
router.post('/:id/classify', requireAudioEngineer, SessionController.classifySession);
router.post('/:id/pairs/ai', requireAudioEngineer, SessionController.classifySession);
router.patch('/:id/tracks/:trackId/label', requireAudioEngineer, SessionController.updateTrackLabel);
router.post('/:id/pairs', requireAudioEngineer, SessionController.createPair);
router.delete('/:id/pairs/:pairId', requireAudioEngineer, SessionController.deletePair);
router.post('/:id/finalize-classification', requireAudioEngineer, SessionController.finalizeClassification);

// UC-13: Core DSP Diagnostic Engine & Mix Health Score
router.post('/:id/diagnose', requireAudioEngineer, SessionController.diagnoseSession);
router.get('/:id/diagnostics', SessionController.getDiagnostics);

// UC-14 & UC-15: DSP Audio Repair Engine
router.post('/:id/repair-auto', requireAudioEngineer, SessionController.repairAuto);
router.post('/:id/repair-custom', requireAudioEngineer, SessionController.repairCustom);

// UC-16: A/B Multitrack Auditioning Player Audio Sources
router.get('/:id/audio-sources', SessionController.getAudioSources);

// UC-17: Unduh Stem Hasil Perbaikan ZIP Lossless
router.get('/:id/download', SessionController.downloadSession);

// UC-18: Unduh Laporan Diagnostik Sesi PDF
router.get('/:id/report', SessionController.downloadReport);

export default router;

