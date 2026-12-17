const PAGE_W = 595.28;
const PAGE_H = 841.89;
export const MARGIN_X = 38;
export const CONTENT_W = PAGE_W - MARGIN_X * 2;

export const FOOTER_LIMIT_Y = 760;

export const COLORS = {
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

/** Paint the audit report background and its horizontal rules. */
export function drawNotebookBackground(doc) {
  doc.save();
  doc.rect(0, 0, PAGE_W, PAGE_H).fill(COLORS.paper);
  doc.lineWidth(0.5).strokeColor(COLORS.paperLine);
  for (let y = 24; y < PAGE_H - 20; y += 24) {
    doc.moveTo(0, y).lineTo(PAGE_W, y).stroke();
  }
  doc.restore();
}

/** Draw a rounded report panel with a border and offset shadow. */
export function drawShadowCard(doc, x, y, w, h, { radius = 10, fill = COLORS.white, sx = 2.5, sy = 3, bw = 1.2 } = {}) {
  doc.save();
  doc.roundedRect(x + sx, y + sy, w, h, radius).fill(COLORS.ink);
  doc.lineWidth(bw).roundedRect(x, y, w, h, radius).fillAndStroke(fill, COLORS.ink);
  doc.restore();
}

/** Draw a labeled badge and return its measured width. */
export function drawPill(doc, x, y, text, { bg = COLORS.warm, textColor = COLORS.ink, fontSize = 7.5, padX = 8, height = 16, shadow = true } = {}) {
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

/** Add a report page with the standard background and starting position. */
export function addNotebookPage(doc) {
  doc.addPage();
  drawNotebookBackground(doc);
  return 38;
}

/** Render the audit heading, branding, and standards badge. */
export function drawPageHeader(doc) {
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

/** Number all buffered pages after the report layout is complete. */
export function drawPageFooters(doc) {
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
