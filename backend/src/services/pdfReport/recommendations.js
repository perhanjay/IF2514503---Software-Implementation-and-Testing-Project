import { COLORS, CONTENT_W, FOOTER_LIMIT_Y, MARGIN_X, addNotebookPage, drawShadowCard } from './pageLayout.js';
import { cleanPdfText } from './text.js';

/** Flatten track advice into a short list with consistent labels and severity. */
function collectRecommendations(tracks) {
  const list = [];
  for (const t of tracks || []) {
    const recs = t.diagnosticResult?.recommendations;
    if (!Array.isArray(recs)) continue;
    const trackName = cleanPdfText(t.fileName || 'Trek Audio');
    for (const rec of recs) {
      const msg = typeof rec === 'object' && rec !== null
        ? rec.message || rec.text || rec.description || JSON.stringify(rec)
        : String(rec);
      list.push({
        track: trackName,
        text: cleanPdfText(msg),
        severity: (typeof rec === 'object' && rec?.severity) || 'INFO'
      });
    }
  }
  // Show a clean-session recommendation when tracks have no recorded advice.
  if (list.length === 0) {
    list.push({
      track: 'Seluruh Stem Audio',
      text: 'Kondisi stem optimal - seluruh parameter DSP memenuhi standar toleransi mixing.',
      severity: 'CLEAN'
    });
  }
  return list.slice(0, 10);
}

/** Lay out and paginate the technical recommendations. */
export function drawRecommendationsSection(doc, tracks, startY) {
  // Measure wrapped recommendation text before laying out each page.
  const items = collectRecommendations(tracks).map((item) => {
    doc.font('Helvetica').fontSize(8);
    const h = doc.heightOfString(`[${item.track}] ${item.text}`, { width: CONTENT_W - 42 });
    return { ...item, rowH: Math.max(20, Math.ceil(h) + 12) };
  });

  const titleBandH = 26;
  let y = startY;
  let idx = 0;

  while (idx < items.length) {
    if (y + titleBandH + items[idx].rowH + 8 > FOOTER_LIMIT_Y) {
      y = addNotebookPage(doc);
    }

    const chunk = [];
    let bodyH = 0;
    while (idx < items.length) {
      if (chunk.length > 0 && y + titleBandH + bodyH + items[idx].rowH + 6 > FOOTER_LIMIT_Y) break;
      chunk.push(items[idx]);
      bodyH += items[idx].rowH;
      idx++;
    }

    const cardH = titleBandH + bodyH + 6;
    drawShadowCard(doc, MARGIN_X, y, CONTENT_W, cardH, { radius: 11, fill: COLORS.white });

    doc.save();
    doc.roundedRect(MARGIN_X + 1, y + 1, CONTENT_W - 2, titleBandH, 10).fill(COLORS.blue);
    doc.rect(MARGIN_X + 1, y + 12, CONTENT_W - 2, titleBandH - 11).fill(COLORS.blue);
    doc.moveTo(MARGIN_X, y + titleBandH).lineTo(MARGIN_X + CONTENT_W, y + titleBandH).lineWidth(1).stroke(COLORS.ink);
    doc.restore();

    doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(9).text('Rekomendasi Teknis Mixing Audio', MARGIN_X + 14, y + 8.5, { lineBreak: false });

    let ry = y + titleBandH + 6;
    chunk.forEach((item, i) => {
      const dotColor = item.severity === 'CRITICAL' ? COLORS.roseText : item.severity === 'WARNING' ? COLORS.amberText : COLORS.emeraldText;
      doc.circle(MARGIN_X + 18, ry + 7, 2.6).fill(dotColor);
      doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(8).text(`[${item.track}] `, MARGIN_X + 27, ry + 3, { continued: true, width: CONTENT_W - 42 });
      doc.font('Helvetica').fillColor(COLORS.slate).text(item.text, { width: CONTENT_W - 42 });

      if (i < chunk.length - 1) {
        doc.moveTo(MARGIN_X + 14, ry + item.rowH - 2).lineTo(MARGIN_X + CONTENT_W - 14, ry + item.rowH - 2).lineWidth(0.5).stroke(COLORS.hairline);
      }
      ry += item.rowH;
    });

    y += cardH + 12;
  }
}
