import { initUpload } from './workbench/workbenchUpload.js';
import { startSeparation, getJobStatus } from './workbench/workbenchSeparation.js';
import { splitAudio } from './workbench/workbenchSplit.js';
import {
  downloadSplitZip,
  downloadJobZip,
  downloadJobStem,
  exportStorageObject
} from './workbench/workbenchExport.js';
import { sendJobToSession } from './workbench/workbenchStudioTransfer.js';

export { enqueueSeparationTask } from './workbench/workbenchSeparation.js';
export { isValidUuid } from './workbench/workbenchValidation.js';

export class WorkbenchService {
  /** Create a presigned Workbench upload target. */
  static async initUpload(userId, options = {}) {
    return initUpload(userId, options);
  }

  /** Queue separation for an uploaded mix. */
  static async startSeparation(userId, file, body = {}) {
    return startSeparation(userId, file, body);
  }

  /** Read the status of a Workbench separation job. */
  static async getJobStatus(jobId, userId) {
    return getJobStatus(jobId, userId);
  }

  /** Cut audio into the requested regions. */
  static async splitAudio(options) {
    return splitAudio(options);
  }

  /** Build a ZIP of a completed split. */
  static async downloadSplitZip(splitId, userId, format = 'auto', { stream = false } = {}) {
    return downloadSplitZip(splitId, userId, format, stream);
  }

  /** Build a ZIP of the separated stems. */
  static async downloadJobZip(jobId, userId, format = 'auto', { stream = false } = {}) {
    return downloadJobZip(jobId, userId, format, stream);
  }

  /** Export one stem in the requested audio format. */
  static async downloadJobStem(jobId, userId, stemName, format = 'auto') {
    return downloadJobStem(jobId, userId, stemName, format);
  }

  /** Convert a Workbench storage object for download. */
  static async exportStorageObject(userId, options) {
    return exportStorageObject(userId, options);
  }

  /** Open selected Workbench stems as a Studio session. */
  static async sendJobToSession(jobId, userId, options = {}) {
    return sendJobToSession(jobId, userId, options);
  }
}
