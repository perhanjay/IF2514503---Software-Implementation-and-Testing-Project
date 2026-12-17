import {
  COLORS,
  CONTENT_W,
  FOOTER_LIMIT_Y,
  MARGIN_X,
  addNotebookPage,
  drawPill,
  drawShadowCard
} from './pageLayout.js';
import { cleanPdfText } from './text.js';

/** Format one track's metrics and measure the row height before drawing. */
function buildTrackRowInfo(doc, track) {
  const diag = track.diagnosticResult || {};
  const rawName = cleanPdfText(track.fileName || `Track_${track.id}`);
  const fileName = rawName.length > 23 ? `${rawName.slice(0, 20)}...` : rawName;
  const instLabel = cleanPdfText(track.instrumentLabel || track.detectedLabel || 'Audio');
  const truePeak = diag.truePeakDbfs !== null && diag.truePeakDbfs !== undefined ? diag.truePeakDbfs : 0.0;
  const corrVal = diag.phaseCorrelation !== null && diag.phaseCorrelation !== undefined ? diag.phaseCorrelation : 1.0;

  const issues = [];
  if (diag.hasPolarityInvert) issues.push('Polaritas 180 deg');
  if (diag.hasClipping) issues.push('Peak Clipping');
  if (diag.hasFakeStereo) issues.push('Haas Stereo');
  if (diag.hasSubRumble) issues.push('Sub-Rumble');
  if (diag.hasCombFiltering) issues.push('Comb Filter');
  if (diag.hasDcOffset) issues.push('DC Offset');

  const isCritical = diag.healthStatus === 'Critical' || diag.hasPolarityInvert || diag.hasClipping;
  const isWarning = diag.healthStatus === 'Warning';
  const isClean = issues.length === 0 && !isWarning && !isCritical;
  const issueStr = issues.length > 0 ? issues.join(', ') : isCritical ? 'Kritis' : isWarning ? 'Peringatan' : 'Bersih';
  doc.font('Helvetica-Bold').fontSize(7.5);
  // Allow extra height when several issues need to fit in the status column.
  const statusH = isClean ? 14 : doc.heightOfString(issueStr, { width: 96 });
  const rowH = Math.max(24, Math.ceil(statusH) + 11);

  return {
    fileName,
    instLabel,
    truePeakText: `${truePeak.toFixed(1)} dBFS`,
    truePeakColor: diag.hasClipping ? COLORS.roseText : COLORS.ink,
    phaseCorrText: `${corrVal >= 0 ? '+' : ''}${corrVal.toFixed(2)}`,
    corrColor: corrVal < 0 ? COLORS.roseText : corrVal < 0.4 ? COLORS.amberText : COLORS.emeraldText,
    dcText: diag.hasDcOffset ? 'OFFSET' : '0.00%',
    dcColor: diag.hasDcOffset ? COLORS.amberText : COLORS.ink,
    isClean,
    issueStr,
    issueColor: isClean ? COLORS.emeraldText : (isCritical ? COLORS.roseText : COLORS.amberText),
    rowH
  };
}

/** Draw the track inventory and repeat the headers as it spans pages. */
export function drawTracksSection(doc, tracks, startY) {
  const rows = (tracks || []).map((t) => buildTrackRowInfo(doc, t));
  const titleBandH = 26;
  const colHeaderH = 19;
  const headerTotalH = titleBandH + colHeaderH;

  let y = startY;
  let idx = 0;

  while (idx < rows.length || (rows.length === 0 && idx === 0)) {
    if (y + headerTotalH + 28 > FOOTER_LIMIT_Y) {
      y = addNotebookPage(doc);
    }

    const chunk = [];
    let bodyH = 0;
    while (idx < rows.length) {
      const nextH = rows[idx].rowH;
      if (chunk.length > 0 && y + headerTotalH + bodyH + nextH > FOOTER_LIMIT_Y) break;
      chunk.push(rows[idx]);
      bodyH += nextH;
      idx++;
    }

    const cardH = headerTotalH + Math.max(28, bodyH);
    drawShadowCard(doc, MARGIN_X, y, CONTENT_W, cardH, { radius: 11, fill: COLORS.white });

    // Top Yellow Title Band (clipped cleanly inside card)
    doc.save();
    doc.roundedRect(MARGIN_X + 1, y + 1, CONTENT_W - 2, titleBandH, 10).fill(COLORS.yellow);
    doc.rect(MARGIN_X + 1, y + 12, CONTENT_W - 2, titleBandH - 11).fill(COLORS.yellow);
    doc.moveTo(MARGIN_X, y + titleBandH).lineTo(MARGIN_X + CONTENT_W, y + titleBandH).lineWidth(1).stroke(COLORS.ink);
    doc.restore();

    doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(9).text('Rekapitulasi Trek Audio', MARGIN_X + 14, y + 8.5, { lineBreak: false });
    const stemPill = `${rows.length} Stem`;
    doc.font('Helvetica-Bold').fontSize(7);
    const pw = Math.ceil(doc.widthOfString(stemPill) + 14);
    drawPill(doc, MARGIN_X + CONTENT_W - pw - 12, y + 5.5, stemPill, { bg: COLORS.white, fontSize: 7, padX: 7, height: 15, shadow: false });

    // Column Header Strip
    const chY = y + titleBandH;
    doc.rect(MARGIN_X + 1, chY, CONTENT_W - 2, colHeaderH).fill(COLORS.warm);
    doc.moveTo(MARGIN_X, chY + colHeaderH).lineTo(MARGIN_X + CONTENT_W, chY + colHeaderH).lineWidth(0.75).stroke(COLORS.ink);

    doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(7);
    doc.text('NAMA TREK / BERKAS', MARGIN_X + 12, chY + 6, { lineBreak: false });
    doc.text('INSTRUMEN', MARGIN_X + 142, chY + 6, { lineBreak: false });
    doc.text('TRUE-PEAK', MARGIN_X + 224, chY + 6, { lineBreak: false });
    doc.text('KORELASI', MARGIN_X + 294, chY + 6, { lineBreak: false });
    doc.text('DC OFFSET', MARGIN_X + 356, chY + 6, { lineBreak: false });
    doc.text('STATUS', MARGIN_X + 414, chY + 6, { lineBreak: false });

    let ry = chY + colHeaderH;
    if (chunk.length === 0) {
      doc.fillColor(COLORS.slate).font('Helvetica').fontSize(8).text('Tidak ada trek audio tercatat.', MARGIN_X + 14, ry + 9);
      idx++;
    } else {
      chunk.forEach((row, rIdx) => {
        if (rIdx % 2 === 1) {
          doc.rect(MARGIN_X + 1.5, ry, CONTENT_W - 3, row.rowH - 0.5).fill('#FAF9F5');
        }
        const textY = ry + 7.5;
        doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(7.8).text(row.fileName, MARGIN_X + 12, textY, { width: 124, lineBreak: false });
        doc.fillColor(COLORS.slate).font('Helvetica').fontSize(7.5).text(row.instLabel, MARGIN_X + 142, textY, { width: 78, lineBreak: false });
        doc.fillColor(row.truePeakColor).font('Courier-Bold').fontSize(7.8).text(row.truePeakText, MARGIN_X + 224, textY, { lineBreak: false });
        doc.fillColor(row.corrColor).font('Courier-Bold').fontSize(7.8).text(row.phaseCorrText, MARGIN_X + 294, textY, { lineBreak: false });
        doc.fillColor(row.dcColor).font('Courier').fontSize(7.5).text(row.dcText, MARGIN_X + 356, textY, { lineBreak: false });

        if (row.isClean) {
          drawPill(doc, MARGIN_X + 414, ry + 4.5, 'Bersih', { bg: COLORS.greenSoft, textColor: COLORS.emeraldText, fontSize: 7, padX: 7, height: 14, shadow: false });
        } else {
          doc.fillColor(row.issueColor).font('Helvetica-Bold').fontSize(7.5).text(row.issueStr, MARGIN_X + 414, ry + 6.5, { width: 96 });
        }

        if (rIdx < chunk.length - 1) {
          doc.moveTo(MARGIN_X + 10, ry + row.rowH).lineTo(MARGIN_X + CONTENT_W - 10, ry + row.rowH).lineWidth(0.5).stroke(COLORS.hairline);
        }
        ry += row.rowH;
      });
    }

    y += cardH + 12;
  }

  return y;
}
