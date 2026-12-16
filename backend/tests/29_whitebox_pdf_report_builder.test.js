import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAuditReportPdf, cleanPdfText } from '../src/services/pdfReportBuilder.js';
import { reportText } from './helpers/pdfText.js';

function pageCount(pdfBuffer) {
  return (pdfBuffer.toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length;
}

describe('PDF report builder white-box behavior', () => {
  it('cleans unsupported text and falls back when input is empty or normalizes to blank', () => {
    assert.equal(cleanPdfText(null), '-');
    assert.equal(cleanPdfText('“Mix” — ‘ready’ 🎚'), '"Mix" - \'ready\'');
    assert.equal(cleanPdfText('🎚'), '-');
    assert.equal(cleanPdfText('   ', 'Unknown'), 'Unknown');
  });

  it('renders optimal, adjustment, and critical health categories with clean and flagged tracks', async () => {
    const states = [
      { healthScore: 96, expected: 'optimal' },
      { healthScore: 72, expected: 'adjustment' },
      { healthScore: 42, expected: 'critical' }
    ];

    for (const state of states) {
      const report = await buildAuditReportPdf({
        title: `Mix ${state.expected}`,
        status: state.expected === 'optimal' ? 'REPAIRED' : 'READY',
        healthScore: state.healthScore,
        sampleRate: 44100,
        bitDepth: 16,
        tracks: [
          { id: 'clean', fileName: 'clean.wav', instrumentLabel: 'Vocals', diagnosticResult: {} },
          {
            id: 'flagged',
            fileName: 'a-very-long-track-name-that-needs-truncation.wav',
            detectedLabel: 'Guitar',
            diagnosticResult: {
              truePeakDbfs: -0.2,
              phaseCorrelation: -0.6,
              hasPolarityInvert: true,
              hasClipping: true,
              hasFakeStereo: true,
              hasSubRumble: true,
              hasCombFiltering: true,
              hasDcOffset: true
            }
          }
        ]
      });

      assert.equal(report.filename, `Polaris_Audit_Mix_${state.expected}.pdf`);
      assert.ok(report.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')));
      assert.ok(pageCount(report.buffer) >= 1);
    }
  });

  it('paginates long track and recommendation sections and handles recommendation fallbacks', async () => {
    const tracks = Array.from({ length: 42 }, (_, index) => ({
      id: `track-${index}`,
      fileName: `stem-${index}.wav`,
      instrumentLabel: index % 2 ? 'Bass' : 'Drums',
      diagnosticResult: {
        phaseCorrelation: index % 3 === 0 ? -0.2 : 0.8,
        recommendations: index === 0
          ? [
              'Plain text recommendation',
              { text: 'Text fallback recommendation', severity: 'WARNING' },
              { description: 'Description fallback recommendation', severity: 'CRITICAL' },
              { code: 'UNMAPPED', severity: 'INFO' },
              ...Array.from({ length: 8 }, (_, n) => ({ message: `Long recommendation ${n}: ${'review this arrangement and preserve headroom '.repeat(7)}`, severity: n % 2 ? 'WARNING' : 'INFO' }))
            ]
          : []
      }
    }));

    const report = await buildAuditReportPdf({
      title: 'Long Session',
      status: 'PROCESSING',
      healthScore: null,
      tracks
    });

    assert.equal(report.filename, 'Polaris_Audit_Long_Session.pdf');
    assert.ok(report.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')));
    assert.ok(pageCount(report.buffer) > 1, 'long content should paginate');
  });

  it('renders empty sessions with the default clean recommendation', async () => {
    const report = await buildAuditReportPdf({ title: '', tracks: [] });
    assert.equal(report.filename, 'Polaris_Audit_Session.pdf');
    assert.ok(report.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')));
    assert.equal(pageCount(report.buffer), 1);
  });

  it('renders a zero-stem audit when the track list is missing', async () => {
    const report = await buildAuditReportPdf({ title: 'Missing inventory' });
    const rendered = reportText(report.buffer);

    assert.equal(report.filename, 'Polaris_Audit_Missing_inventory.pdf');
    assert.equal(pageCount(report.buffer), 1);
    assert.match(rendered, /TOTAL TREK\n0 Stem\n/);
    assert.match(rendered, /Tidak ada trek audio tercatat\./);
    assert.match(rendered, /\[Seluruh Stem Audio\]\s*Kondisi stem optimal/);
  });

  it('renders a track with no file name or diagnostic result using the report defaults', async () => {
    const report = await buildAuditReportPdf({
      title: 'Partially analyzed',
      tracks: [{ id: 'vocal-01', diagnosticResult: null }]
    });
    const rendered = reportText(report.buffer);

    assert.match(rendered, /TOTAL TREK\n1 Stem\n/);
    assert.match(rendered, /Track_vocal-01\nAudio\n0\.0 dBFS\n\+1\.00\n0\.00%\nBersih/);
    assert.match(rendered, /\[Seluruh Stem Audio\]\s*Kondisi stem optimal/);
  });
});
