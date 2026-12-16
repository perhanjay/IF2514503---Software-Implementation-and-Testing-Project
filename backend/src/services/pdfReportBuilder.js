import PDFDocument from 'pdfkit';

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN_X = 38;
const CONTENT_W = PAGE_W - MARGIN_X * 2; // 519.28pt
const FOOTER_LIMIT_Y = 760;

const COLORS = {
  paper: '#FCFCFB',
  paperLine: '#ECEBE7',
  white: '#FFFFFF',
  warm: '#F5F3EB',
  mist: '#EAEEF4',
  ink: '#111111',
  slate: '#60605E',
  hairline: '#D4D4D0',
  yellow: '#FFDA40',
  yellowSoft: '#FFF099',
  blue: '#87D7FF',
  greenSoft: '#D8F3DC',
  pinkSoft: '#FFCAE6',
  emeraldText: '#047857',
  roseText: '#BE123C',
  amberText: '#B45309'
};

export function cleanPdfText(str, fallback = '-') {
  if (!str) return fallback;
  return (
    String(str)
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
      .trim() || fallback
  );
}

function drawNotebookBackground(doc) {
  doc.save();
  doc.rect(0, 0, PAGE_W, PAGE_H).fill(COLORS.paper);
  doc.lineWidth(0.5).strokeColor(COLORS.paperLine);
  for (let y = 24; y < PAGE_H - 20; y += 24) {
    doc.moveTo(0, y).lineTo(PAGE_W, y).stroke();
  }
  doc.restore();
}

function drawShadowCard(doc, x, y, w, h, { radius = 10, fill = COLORS.white, sx = 2.5, sy = 3, bw = 1.2 } = {}) {
  doc.save();
  doc.roundedRect(x + sx, y + sy, w, h, radius).fill(COLORS.ink);
  doc.lineWidth(bw).roundedRect(x, y, w, h, radius).fillAndStroke(fill, COLORS.ink);
  doc.restore();
}

function drawPill(doc, x, y, text, { bg = COLORS.warm, textColor = COLORS.ink, fontSize = 7.5, padX = 8, height = 16, shadow = true } = {}) {
  doc.save();
  doc.font('Helvetica-Bold').fontSize(fontSize);
  const w = Math.ceil(doc.widthOfString(text) + padX * 2);
  const r = height / 2;
  if (shadow) {
    doc.roundedRect(x + 1, y + 1.5, w, height, r).fill(COLORS.ink);
  }
  doc.lineWidth(1).roundedRect(x, y, w, height, r).fillAndStroke(bg, COLORS.ink);
  doc.fillColor(textColor).text(text, x, y + (height - fontSize) / 2 - 0.5, { width: w, align: 'center', lineBreak: false });
  doc.restore();
  return w;
}

function addNotebookPage(doc) {
  doc.addPage();
  drawNotebookBackground(doc);
  return 38;
}

function drawPageHeader(doc) {
  // Emblem Keycap P
  drawShadowCard(doc, MARGIN_X, 34, 28, 28, { radius: 7, fill: COLORS.yellow, sx: 2, sy: 2.5, bw: 1.2 });
  doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(14).text('P', MARGIN_X, 41, { width: 28, align: 'center', lineBreak: false });

  // Brand Title & Subtitle
  doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(15.5).text('Polaris Audio', MARGIN_X + 37, 34, { lineBreak: false });
  doc.fillColor(COLORS.slate).font('Helvetica').fontSize(8).text('Workstation Diagnostik & Persiapan Mixing Multitrack', MARGIN_X + 37, 52, { lineBreak: false });

  // Right Pill Badge + Standard Label
  doc.font('Helvetica-Bold').fontSize(7.5);
  const badgeText = 'LAPORAN AUDIT DSP';
  const badgeW = Math.ceil(doc.widthOfString(badgeText) + 18);
  drawPill(doc, MARGIN_X + CONTENT_W - badgeW, 34, badgeText, { bg: COLORS.blue, fontSize: 7.5, padX: 9, height: 18 });
  doc.fillColor(COLORS.slate).font('Helvetica-Bold').fontSize(7).text('ITU-R BS.1770-4 COMPLIANT', MARGIN_X + CONTENT_W - 150, 56, {
    width: 150,
    align: 'right',
    lineBreak: false
  });
}

function drawMetadataCard(doc, session, startY) {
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

function drawHealthScoreCard(doc, session, startY) {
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

function drawTracksSection(doc, tracks, startY) {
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
  if (list.length === 0) {
    list.push({
      track: 'Seluruh Stem Audio',
      text: 'Kondisi stem optimal - seluruh parameter DSP memenuhi standar toleransi mixing.',
      severity: 'CLEAN'
    });
  }
  return list.slice(0, 10);
}

function drawRecommendationsSection(doc, tracks, startY) {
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

function drawPageFooters(doc) {
  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    doc.moveTo(MARGIN_X, 786).lineTo(MARGIN_X + CONTENT_W, 786).lineWidth(0.75).stroke(COLORS.ink);
    doc.fillColor(COLORS.slate).font('Helvetica').fontSize(7.5).text(
      'Polaris Audio - Workstation Persiapan Mixing & DSP Deterministik ITU-R BS.1770-4',
      MARGIN_X,
      795,
      { lineBreak: false }
    );
    doc.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(7.5).text(
      `Halaman ${p + 1} / ${range.count}`,
      MARGIN_X + CONTENT_W - 100,
      795,
      { width: 100, align: 'right', lineBreak: false }
    );
  }
}

/**
 * Menghasilkan PDF Laporan Diagnostik Audit Audio bergaya Retro Studio v2.
 */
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

    drawPageFooters(doc);
    doc.end();
  });
}
