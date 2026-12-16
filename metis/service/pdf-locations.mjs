const maxRects = 64;
const maxLocatedWordsPerPage = 4096;
const coordinate = value => Number.isFinite(value) && Math.abs(value) < 10_000_000;
const validRect = rect => Array.isArray(rect) && rect.length === 4 && rect.every(coordinate) && rect[0] < rect[2] && rect[1] < rect[3];
export const validPdfRects = rects => Array.isArray(rects) && rects.length > 0 && rects.length <= maxRects && rects.every(validRect);
export const normalisePageText = text => text.replace(/\s+/gu, " ").trim();

function rasterRect(fields, viewport, width, height) {
  const [x, y, w, h] = fields.slice(6, 10).map(Number);
  if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) return null;
  const [x1, y1] = viewport.convertToPdfPoint(x, y);
  const [x2, y2] = viewport.convertToPdfPoint(x + w, y + h);
  const rect = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]
    .map(value => Math.round(value * 1000) / 1000);
  return validRect(rect) ? rect : null;
}

export function locateOcrWords(text, tsv, viewport, {width, height}, limit) {
  if (!text || !tsv) return undefined;
  const words = [];
  let offset = 0;
  for (const row of tsv.split("\n")) {
    if (!row.startsWith("5\t")) continue;
    const fields = row.split("\t");
    const textOfWord = normalisePageText(fields.slice(11).join("\t"));
    if (!textOfWord) continue;
    if (text[offset] === " ") offset++;
    // TSV and plain text can differ on complex scans. Require the same words in order.
    if (!text.startsWith(textOfWord, offset)) return undefined;
    const end = offset + textOfWord.length;
    if (offset < limit && words.length < maxLocatedWordsPerPage) words.push({start: offset, end, line: fields.slice(1, 5).join("/"),
      leading: textOfWord.match(/^\p{P}+/u)?.[0].length ?? 0, trailing: textOfWord.match(/\p{P}+$/u)?.[0].length ?? 0,
      rect: rasterRect(fields, viewport, width, height)});
    offset = end;
  }
  return offset === text.length && words.length ? words : undefined;
}

export function ocrEvidenceRects(words, offset, quote) {
  if (!words?.length) return undefined;
  const start = offset + quote.length - quote.trimStart().length;
  const end = offset + quote.trimEnd().length;
  const lines = new Map();
  let last;
  for (const word of words) {
    if (word.end <= start) continue;
    if (word.start >= end) break;
    // The marker can include adjacent punctuation in the same OCR word box.
    const incompleteStart = !last && (start < word.start || start > word.start + word.leading);
    if (!word.rect || incompleteStart || end < word.end - word.trailing) return undefined;
    const previous = lines.get(word.line);
    const [x1, y1, x2, y2] = word.rect;
    lines.set(word.line, previous ? [Math.min(previous[0], x1), Math.min(previous[1], y1),
      Math.max(previous[2], x2), Math.max(previous[3], y2)] : word.rect);
    if (lines.size > maxRects) return undefined;
    last = word;
  }
  return last?.end >= end ? [...lines.values()] : undefined;
}
