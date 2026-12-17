import {
  waitForSessionJob,
  recoverInterruptedStudioJobs,
  getSessionJobStatus
} from './session/studioJobs.js';
import { initSession, completeUpload } from './session/sessionPresignedUpload.js';
import { uploadDirect } from './session/sessionDirectUpload.js';
import { verifySession } from './session/sessionIntegrity.js';
import {
  getUserSessions,
  getSessionDetails,
  updateSessionTitle,
  deleteSession,
  cleanupAbandonedUploads
} from './session/sessionLifecycle.js';
import {
  classifySession,
  updateTrackLabel,
  createTrackPair,
  deleteTrackPair,
  finalizeClassification
} from './session/sessionClassification.js';
import { diagnoseSession, getSessionDiagnostics } from './session/sessionDiagnostics.js';
import { repairSession } from './session/sessionRepair.js';
import {
  generateRawPreviews,
  scheduleRawPreviewGeneration,
  getSessionAudioSources
} from './session/sessionAudioSources.js';
import { downloadSessionRepairedZip } from './session/sessionZipExport.js';
import { generateSessionReportPdf } from './session/sessionReport.js';

export { isValidUuid } from './session/sessionValidation.js';

export class SessionService {
  /** Create a session and issue its staging upload URLs. */
  static async initSession(userId, title, filesMetadata) {
    return initSession(userId, title, filesMetadata);
  }

  /** Validate and finalize an existing staged upload. */
  static async completeUpload(sessionId, userId = null) {
    return completeUpload.call(this, sessionId, userId);
  }

  /** Ingest a session from direct stem files or a ZIP archive. */
  static async uploadDirect(userId, title, files) {
    return uploadDirect.call(this, userId, title, files);
  }

  /** Check the uploaded session's audio integrity. */
  static async verifySession(sessionId, userId = null) {
    return verifySession(sessionId, userId);
  }

  /** List a user's Studio sessions. */
  static async getUserSessions(userId) {
    return getUserSessions(userId);
  }

  /** Read the details of an authorized session. */
  static async getSessionDetails(sessionId, userId, isAdmin = false) {
    return getSessionDetails(sessionId, userId, isAdmin);
  }

  /** Rename a Studio session. */
  static async updateSessionTitle(sessionId, userId, title) {
    return updateSessionTitle(sessionId, userId, title);
  }

  /** Delete a session and its stored audio. */
  static async deleteSession(sessionId, userId) {
    return deleteSession(sessionId, userId);
  }

  /** Clean up incomplete session uploads older than the configured cutoff. */
  static async cleanupAbandonedUploads({ maxAgeHours = 24 } = {}) {
    return cleanupAbandonedUploads(maxAgeHours);
  }

  /** Wait for a pending Studio job for the specified session. */
  static async waitForSessionJob(sessionId) {
    return waitForSessionJob(sessionId);
  }

  /** Recover Studio jobs whose processing lease expired. */
  static async recoverInterruptedStudioJobs() {
    return recoverInterruptedStudioJobs();
  }

  /** Read the latest state of a session's background job. */
  static async getSessionJobStatus(sessionId, userId, isAdmin = false) {
    return getSessionJobStatus(sessionId, userId, isAdmin);
  }

  /** Queue Studio track classification. */
  static async classifySession(sessionId, userId = null) {
    return classifySession(sessionId, userId);
  }

  /** Set a manual instrument label for a track. */
  static async updateTrackLabel(trackId, newLabel, userId = null, sessionId = null) {
    return updateTrackLabel(trackId, newLabel, userId, sessionId);
  }

  /** Create a pair from two session tracks. */
  static async createTrackPair(sessionId, trackAId, trackBId, pairType = 'MIC_PAIR', userId = null) {
    return createTrackPair(sessionId, trackAId, trackBId, pairType, userId);
  }

  /** Remove an existing track pair. */
  static async deleteTrackPair(pairId, userId = null, sessionId = null) {
    return deleteTrackPair(pairId, userId, sessionId);
  }

  /** Confirm track labels and pairs. */
  static async finalizeClassification(sessionId, userId = null) {
    return finalizeClassification(sessionId, userId);
  }

  /** Queue the DSP diagnostics job. */
  static async diagnoseSession(sessionId, userId = null) {
    return diagnoseSession(sessionId, userId);
  }

  /** Read the saved DSP diagnostics. */
  static async getSessionDiagnostics(sessionId, userId = null, isAdmin = false) {
    return getSessionDiagnostics(sessionId, userId, isAdmin);
  }

  /** Read diagnostics through the original service method name. */
  static async getDiagnostics(sessionId, userId = null, isAdmin = false) {
    return this.getSessionDiagnostics(sessionId, userId, isAdmin);
  }

  /** Queue an automatic or custom Studio repair. */
  static async repairSession(sessionId, userId, mode = 'AUTO', customSettings = null) {
    return repairSession(sessionId, userId, mode, customSettings);
  }

  /** Create preview audio for the original stems. */
  static async generateRawPreviews(sessionId, tracks = []) {
    return generateRawPreviews(sessionId, tracks);
  }

  /** Schedule original-stem previews after upload. */
  static scheduleRawPreviewGeneration(sessionId, tracks = []) {
    return scheduleRawPreviewGeneration.call(this, sessionId, tracks);
  }

  /** Read signed URLs for the A/B player. */
  static async getSessionAudioSources(sessionId, userId) {
    return getSessionAudioSources(sessionId, userId);
  }

  /** Build a ZIP containing the repaired stems. */
  static async downloadSessionRepairedZip(sessionId, userId, { stream = false, format = 'auto', signal } = {}) {
    return downloadSessionRepairedZip(sessionId, userId, stream, format, signal);
  }

  /** Build the PDF audit report from saved diagnostics. */
  static async generateSessionReportPdf(sessionId, userId, isAdmin = false) {
    return generateSessionReportPdf(sessionId, userId, isAdmin);
  }

  /** Generate the audit PDF through the original service method name. */
  static async downloadReport(sessionId, userId, isAdmin = false) {
    return this.generateSessionReportPdf(sessionId, userId, isAdmin);
  }
}
