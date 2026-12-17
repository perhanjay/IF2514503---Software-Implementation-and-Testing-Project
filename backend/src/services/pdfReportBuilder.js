import PDFDocument from 'pdfkit';
import { drawNotebookBackground, drawPageHeader, drawPageFooters } from './pdfReport/pageLayout.js';
import { drawMetadataCard, drawHealthScoreCard } from './pdfReport/sessionSummary.js';
import { drawTracksSection } from './pdfReport/trackTable.js';
import { drawRecommendationsSection } from './pdfReport/recommendations.js';
import { cleanPdfText } from './pdfReport/text.js';

export { cleanPdfText };

/** Render the complete Studio audit and return its PDF bytes and download name. */
export function buildAuditReportPdf(session) {
  const safeTitle = (session.title || 'Session').replace(/[^a-zA-Z0-9_\-\.]/g, '_');

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      bufferPages: true,
      margin: 0,
      size: 'A4',
      info: {
        Title: `Polaris Audio Audit - ${cleanPdfText(session.title || 'Session')}`,
        Author: 'Polaris Audio DSP Engine',
        Subject: 'Multitrack Mixing Preparation & Deterministic DSP Diagnostics Report'
      }
    });

    const buffers = [];
    doc.on('data', (chunk) => buffers.push(chunk));
    doc.on('end', () => {
      // Resolve the report once PDFKit has emitted the complete document.
      resolve({
        filename: `Polaris_Audit_${safeTitle}.pdf`,
        buffer: Buffer.concat(buffers)
      });
    });
    doc.on('error', reject);

    drawNotebookBackground(doc);
    drawPageHeader(doc);

    let y = 78;
    y = drawMetadataCard(doc, session, y);
    y = drawHealthScoreCard(doc, session, y);
    y = drawTracksSection(doc, session.tracks || [], y);
    drawRecommendationsSection(doc, session.tracks || [], y);

    // Draw page numbers after the content has determined the final page count.
    drawPageFooters(doc);
    doc.end();
  });
}
