import { buildAuditReportPdf } from '../pdfReportBuilder.js';
import prisma from '../../config/prisma.js';
import { TOKEN_PRICING } from '../../config/pricing.js';
import { WalletService } from '../walletService.js';
import { runWithConcurrency } from '../../utils/concurrency.js';
import { readS3AudioHeaderFormat } from '../../utils/s3AudioMeta.js';
import { assertSessionReadyForProcessing, isValidUuid } from './sessionValidation.js';
import { S3_CONCURRENCY } from './sessionStorage.js';
import { commonFormatValue } from './sessionIntegrity.js';

const REPORT_CODEC_LABELS = new Map([['PCM', 'PCM'], ['IEEE_FLOAT', 'Float']]);
const REPORT_CONTAINER_LABELS = new Map([
  ['WAVE', 'WAV'], ['FLAC', 'FLAC'], ['MPEG', 'MPEG'], ['AIFF', 'AIFF']
]);

/** Read the track headers to identify the original codec and container for the report. */
async function readReportSourceEncoding(tracks) {
  const encodings = await runWithConcurrency(tracks, S3_CONCURRENCY, async ({ originalStorageKey }) => {
    if (!originalStorageKey) return null;
    try {
      const format = await readS3AudioHeaderFormat(originalStorageKey);
      return REPORT_CODEC_LABELS.get(format.codec) ?? REPORT_CONTAINER_LABELS.get(format.container) ?? null;
    } catch {
      // Saved diagnostics remain reportable when an original audio header is unavailable.
      return null;
    }
  });

  const knownEncodings = new Set(encodings.filter(Boolean));
  return knownEncodings.size > 1 ? 'Campuran' : commonFormatValue(encodings);
}

/**
 * Generate an audit PDF from the saved diagnostics before charging the user.
 * See UC-18.
 */
export async function generateSessionReportPdf(sessionId, userId, isAdmin) {
  if (!isValidUuid(sessionId)) {
    const err = new Error('Sesi tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      tracks: {
        include: { diagnosticResult: true }
      },
      trackPairs: {
        include: { trackA: true, trackB: true }
      }
    }
  });

  if (!session) {
    const err = new Error('Sesi tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  if (!isAdmin && session.userId !== userId) {
    const err = new Error('Akses ditolak: Anda bukan pemilik sesi ini');
    err.statusCode = 403;
    throw err;
  }

  assertSessionReadyForProcessing(session);
  const hasDiagnostics = session.healthScore !== null || session.tracks.some(t => t.diagnosticResult !== null);
  if (!hasDiagnostics) {
    const err = new Error('Sesi belum memiliki laporan diagnostik');
    err.statusCode = 400;
    throw err;
  }

  const reportCost = TOKEN_PRICING.PDF_REPORT;
  const action = 'mengunduh laporan audit PDF';
  if (!isAdmin) {
    await WalletService.ensureSufficientBalance(userId, reportCost, action);
  }

  const sourceEncoding = await readReportSourceEncoding(session.tracks);
  // Render the PDF before the billing transaction so failed rendering leaves the balance intact.
  const report = await buildAuditReportPdf({ ...session, sourceEncoding });
  if (isAdmin) return report;

  await WalletService.debitWithBalanceCheck(
    userId,
    reportCost,
    'DEDUCTION',
    `Unduh Laporan Audit PDF: ${session.title}`,
    session.id,
    action
  );
  return report;
}
