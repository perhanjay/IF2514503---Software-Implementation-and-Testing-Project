import { COLORS, CONTENT_W, MARGIN_X, drawPill, drawShadowCard } from './pageLayout.js';
import { cleanPdfText } from './text.js';

/** Render the title, audit date, status, stem count, and source format. */
export function drawMetadataCard(doc, session, startY) {
  const titleText = cleanPdfText(session.title, 'Untitled Session');
  doc.font('Helvetica-Bold').fontSize(9.5);
  const titleW = CONTENT_W - 86;
  const titleH = Math.min(26, Math.max(12, doc.heightOfString(titleText, { width: titleW })));

  const topPad = 12;
  const dividerOffset = topPad + titleH + 9;
  const bottomBandH = 40;
  const cardH = dividerOffset + bottomBandH;

  drawShadowCard(doc, MARGIN_X, startY, CONTENT_W, cardH, { radius: 11, fill: COLORS.white });

  // Top Row: Judul Sesi (wraps cleanly without overlapping right fields)
  doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(7.5).text('JUDUL SESI', MARGIN_X + 14, startY + topPad + 1, { lineBreak: false });
  doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(9.5).text(titleText, MARGIN_X + 74, startY + topPad - 0.5, {
    width: titleW,
    height: 26,
    ellipsis: true
  });

  // Warm Bottom 4-Column Telemetry Strip inside card
  const stripY = startY + dividerOffset;
  doc.save();
  doc.rect(MARGIN_X + 1, stripY, CONTENT_W - 2, bottomBandH - 10).fill(COLORS.warm);
  doc.roundedRect(MARGIN_X + 1, stripY + 6, CONTENT_W - 2, bottomBandH - 7, 9).fill(COLORS.warm);
  doc.moveTo(MARGIN_X, stripY).lineTo(MARGIN_X + CONTENT_W, stripY).lineWidth(0.9).stroke(COLORS.ink);
  doc.restore();

  const statusText = session.status === 'REPAIRED' ? 'Diperbaiki DSP' : cleanPdfText(session.status, 'Siap');
  const statusBg = session.status === 'REPAIRED' ? COLORS.greenSoft : COLORS.blue;
  const auditDate = new Date().toLocaleDateString('id-ID', { year: 'numeric', month: 'short', day: 'numeric' });
  const sampleRateText = session.sampleRate ? `${session.sampleRate / 1000} kHz` : null;
  const bitDepthText = session.bitDepth ? `${session.bitDepth}-bit` : null;
  const encodingText = [bitDepthText, session.sourceEncoding].filter(Boolean).join(' ');
  const audioSpec = [sampleRateText, encodingText].filter(Boolean).join(' / ') || 'Tidak diketahui';
  const stemCount = `${(session.tracks || []).length} Stem`;

  const cols = [
    { x: MARGIN_X + 14, label: 'STATUS SESI', isPill: true, val: statusText, bg: statusBg },
    { x: MARGIN_X + 150, label: 'TANGGAL AUDIT', val: auditDate },
    { x: MARGIN_X + 275, label: 'FORMAT SUMBER', val: audioSpec, mono: true },
    { x: MARGIN_X + 425, label: 'TOTAL TREK', val: stemCount }
  ];

  for (const col of cols) {
    doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(6.8).text(col.label, col.x, stripY + 7, { lineBreak: false });
    if (col.isPill) {
      drawPill(doc, col.x, stripY + 17, col.val, { bg: col.bg, fontSize: 7, padX: 7, height: 15, shadow: false });
    } else {
      doc.fillColor(COLORS.ink).font(col.mono ? 'Courier-Bold' : 'Helvetica-Bold').fontSize(8.5).text(col.val, col.x, stripY + 19, { lineBreak: false });
    }
  }

  return startY + cardH + 12;
}

/** Render the mix health score and explain the session's status. */
export function drawHealthScoreCard(doc, session, startY) {
  const score = session.healthScore ?? 100;
  const diagnostics = (session.tracks || []).map((track) => track.diagnosticResult);
  const hasCritical = diagnostics.some((diag) => diag?.healthStatus === 'Critical');
  const hasWarning = diagnostics.some((diag) => diag?.healthStatus === 'Warning' || diag?.hasDcOffset);
  let statusCategory = 'Optimal (Bersih)';
  let boxBg = COLORS.greenSoft;
  let scoreTextColor = COLORS.emeraldText;
  let statusDesc = 'Sesi selaras sempurna (zero-aligned), tanpa anomali polaritas fasa atau digital clipping.';

  if (hasCritical || score < 65) {
    statusCategory = 'Kritis (Perlu Tindakan)';
    boxBg = COLORS.pinkSoft;
    scoreTextColor = COLORS.roseText;
    statusDesc = 'Diagnosis menemukan anomali audio kritis. Lihat status trek dan rekomendasi perbaikan DSP.';
  } else if (hasWarning || score < 90) {
    statusCategory = 'Perlu Penyesuaian';
    boxBg = COLORS.yellowSoft;
    scoreTextColor = COLORS.amberText;
    statusDesc = 'Diagnosis menemukan kondisi audio yang perlu ditinjau. Lihat status trek dan rekomendasi.';
  }

  const cardH = 68;
  drawShadowCard(doc, MARGIN_X, startY, CONTENT_W, cardH, { radius: 11, fill: COLORS.white });

  // Score Inner Box
  const bx = MARGIN_X + 12;
  const by = startY + 10;
  doc.save();
  doc.lineWidth(1.1).roundedRect(bx, by, 114, 48, 8).fillAndStroke(boxBg, COLORS.ink);
  doc.restore();

  doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(6.8).text('MIX HEALTH SCORE', bx + 10, by + 8, { lineBreak: false });
  const scoreStr = `${Math.round(score)}`;
  doc.fillColor(scoreTextColor).font('Helvetica-Bold').fontSize(21).text(scoreStr, bx + 10, by + 20, { lineBreak: false });
  const scoreW = doc.widthOfString(scoreStr);
  doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(9.5).text('/ 100', bx + 14 + scoreW, by + 28, { lineBreak: false });

  // Right Status Details
  const rx = bx + 128;
  doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(7).text('KONDISI AKUSTIK & FASA SESI', rx, by + 2, { lineBreak: false });
  drawPill(doc, rx, by + 13, statusCategory, { bg: boxBg, textColor: COLORS.ink, fontSize: 7.5, padX: 8, height: 15, shadow: false });
  doc.fillColor(COLORS.ink).font('Helvetica').fontSize(8).text(statusDesc, rx, by + 32, { width: CONTENT_W - 154 });

  return startY + cardH + 12;
}
