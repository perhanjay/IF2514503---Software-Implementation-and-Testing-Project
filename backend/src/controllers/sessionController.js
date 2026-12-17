import { initUpload, completeUpload, uploadDirect, verifySession } from './session/sessionUploadController.js';
import {
  listSessions,
  getDetails,
  getJobStatus,
  updateTitle,
  deleteSession
} from './session/sessionLifecycleController.js';
import {
  classifySession,
  updateTrackLabel,
  createPair,
  deletePair,
  finalizeClassification
} from './session/sessionClassificationController.js';
import { diagnoseSession, getDiagnostics } from './session/sessionDiagnosticsController.js';
import { repairAuto, repairCustom } from './session/sessionRepairController.js';
import { getAudioSources, downloadSession, downloadReport } from './session/sessionDeliveryController.js';

export class SessionController {
  /** Handle requests to start a presigned Studio upload. */
  static async initUpload(req, res) {
    return initUpload(req, res);
  }

  /** Handle requests to finish a staged Studio upload. */
  static async completeUpload(req, res) {
    return completeUpload(req, res);
  }

  /** Handle direct uploads of stems or ZIP archives. */
  static async uploadDirect(req, res) {
    return uploadDirect(req, res);
  }

  /** Handle the Studio integrity check. */
  static async verifySession(req, res) {
    return verifySession(req, res);
  }

  /** Handle requests for the user's session list. */
  static async listSessions(req, res) {
    return listSessions(req, res);
  }

  /** Handle requests for a single session. */
  static async getDetails(req, res) {
    return getDetails(req, res);
  }

  /** Handle polling for the active Studio job. */
  static async getJobStatus(req, res) {
    return getJobStatus(req, res);
  }

  /** Handle requests to start AI classification. */
  static async classifySession(req, res) {
    return classifySession(req, res);
  }

  /** Handle manual changes to a track's label. */
  static async updateTrackLabel(req, res) {
    return updateTrackLabel(req, res);
  }

  /** Handle requests to pair two session tracks. */
  static async createPair(req, res) {
    return createPair(req, res);
  }

  /** Handle requests to remove a track pair. */
  static async deletePair(req, res) {
    return deletePair(req, res);
  }

  /** Handle confirmation of track labels and pairs. */
  static async finalizeClassification(req, res) {
    return finalizeClassification(req, res);
  }

  /** Handle requests to start a DSP scan. */
  static async diagnoseSession(req, res) {
    return diagnoseSession(req, res);
  }

  /** Handle requests for saved DSP metrics. */
  static async getDiagnostics(req, res) {
    return getDiagnostics(req, res);
  }

  /** Handle updates to a session's title. */
  static async updateTitle(req, res) {
    return updateTitle(req, res);
  }

  /** Handle session deletion. */
  static async deleteSession(req, res) {
    return deleteSession(req, res);
  }

  /** Handle one-click DSP repair. */
  static async repairAuto(req, res) {
    return repairAuto(req, res);
  }

  /** Handle DSP repair with user-selected settings. */
  static async repairCustom(req, res) {
    return repairCustom(req, res);
  }

  /** Handle requests for audio URLs for the A/B player. */
  static async getAudioSources(req, res) {
    return getAudioSources(req, res);
  }

  /** Handle downloads of repaired stems as a ZIP. */
  static async downloadSession(req, res) {
    return downloadSession(req, res);
  }

  /** Handle downloads of the PDF audit report. */
  static async downloadReport(req, res) {
    return downloadReport(req, res);
  }
}
