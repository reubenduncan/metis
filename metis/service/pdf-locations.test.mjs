import assert from "node:assert/strict";
import test from "node:test";
import {locateOcrWords, ocrEvidenceRects} from "./pdf-locations.mjs";

const raster = {width: 200, height: 100};
const viewport = {convertToPdfPoint: (x, y) => [100 + y, 200 + x]};
const row = (line, number, x, y, text) => [5, 1, 1, 1, line, number, x, y, 10, 8, 99, text].join("\t");
const text = "Alpha beta. Alpha gamma";
const rows = [row(1, 1, 0, 10, "Alpha"), row(1, 2, 12, 10, "beta."),
  row(2, 1, 0, 30, "Alpha"), row(2, 2, 12, 30, "gamma")];

test("OCR evidence uses complete words at the cited offset and keeps separate lines in PDF coordinates", () => {
  const words = locateOcrWords(text, rows.join("\n"), viewport, raster, 100);
  assert.deepEqual(ocrEvidenceRects(words, 0, "Alpha beta"), [[110, 200, 118, 222]]);
  assert.deepEqual(ocrEvidenceRects(words, 0, "Alpha"), [[110, 200, 118, 210]]);
  assert.deepEqual(ocrEvidenceRects(words, text.lastIndexOf("Alpha"), "Alpha"), [[130, 200, 138, 210]]);
  assert.deepEqual(ocrEvidenceRects(words, 5, " beta. Alpha "), [[110, 212, 118, 222], [130, 200, 138, 210]]);
  assert.equal(ocrEvidenceRects(words, 1, "lpha"), undefined);
  assert.equal(ocrEvidenceRects(words, 0, "Alph"), undefined);
});

test("OCR locations fall back if word text differs or a quoted word has no valid bounds", () => {
  assert.equal(locateOcrWords("Alpha bet. Alpha gamma", rows.join("\n"), viewport, raster, 100), undefined);
  const invalid = [...rows.slice(0, 3), row(2, 2, 195, 30, "gamma")].join("\n");
  const words = locateOcrWords(text, invalid, viewport, raster, 100);
  assert.deepEqual(ocrEvidenceRects(words, 0, "Alpha"), [[110, 200, 118, 210]]);
  assert.equal(ocrEvidenceRects(words, text.lastIndexOf("Alpha"), "Alpha gamma"), undefined);
  const bounded = locateOcrWords(text, rows.join("\n"), viewport, raster, 12);
  assert.equal(bounded.length, 2);
  assert.equal(ocrEvidenceRects(bounded, text.lastIndexOf("Alpha"), "Alpha"), undefined);
});
