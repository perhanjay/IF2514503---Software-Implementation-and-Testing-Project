/** Replace characters the PDF renderer cannot display and use a fallback for empty text. */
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
