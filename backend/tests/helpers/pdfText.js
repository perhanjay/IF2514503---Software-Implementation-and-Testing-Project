import { inflateSync } from 'node:zlib';

export function reportText(pdfBuffer) {
  const text = [];
  const streams = pdfBuffer.toString('latin1').matchAll(/\/Filter \/FlateDecode\s*>>\s*stream\n(.*?)\nendstream/gs);
  for (const [, stream] of streams) {
    const contents = inflateSync(Buffer.from(stream, 'latin1')).toString('latin1');
    // PDFKit writes text as hex strings interleaved with kerning adjustments.
    for (const [, textRun] of contents.matchAll(/^\[(.*)\] TJ$/gm)) {
      const words = [...textRun.matchAll(/<([\da-f]+)>/gi)]
        .map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1'));
      text.push(words.join(''));
    }
  }
  return text.join('\n');
}
