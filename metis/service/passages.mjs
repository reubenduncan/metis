import {parentPort, workerData} from "node:worker_threads";
import {createRequire} from "node:module";
import {dirname, join, sep} from "node:path";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";
import {ApiError} from "./errors.mjs";
import {locateOcrWords, normalisePageText} from "./pdf-locations.mjs";

const {bytes, ocr, limits, pageRange, locateOcr} = workerData;
const require = createRequire(import.meta.url);
const pdfAssets = dirname(require.resolve("pdfjs-dist/package.json"));
const asset = dir => join(pdfAssets, dir) + sep;
const characters = text => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
let recognizer;

async function recognise(page, limit) {
  const original = page.getViewport({scale: 1});
  const scale = Math.min(200 / 72, Math.sqrt(4_000_000 / (original.width * original.height)),
    4096 / Math.max(original.width, original.height));
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  const viewport = page.getViewport({scale});
  const {createCanvas} = await import("@napi-rs/canvas");
  const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
  try {
    await page.render({canvasContext: canvas.getContext("2d"), canvas, viewport, background: "#ffffff"}).promise;
    if (!recognizer) {
      const {default: {createWorker, OEM, PSM}} = await import("tesseract.js");
      recognizer = await createWorker(ocr.languages, OEM.LSTM_ONLY, {langPath: ocr.dataDir, cacheMethod: "none",
        errorHandler: () => {}});
      await recognizer.setParameters({tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: "200"});
    }
    const {data} = await recognizer.recognize(await canvas.encode("png"), {}, {text: true, tsv: locateOcr});
    const text = normalisePageText(data.text);
    const words = locateOcr && locateOcrWords(text, data.tsv, viewport, canvas, limit);
    return {text, confidence: data.confidence, words};
  } finally {
    canvas.width = canvas.height = 0;
  }
}

try {
  const task = getDocument({data: bytes, isEvalSupported: false, useSystemFonts: false, useWorkerFetch: false,
    disableFontFace: true, stopAtErrors: true, verbosity: 0, maxImageSize: 24_000_000,
    cMapUrl: asset("cmaps"), standardFontDataUrl: asset("standard_fonts"), wasmUrl: asset("wasm"), iccUrl: asset("iccs")});
  const pdf = await task.promise;
  const totalPages = pdf.numPages;
  const pages = [];
  try {
    const first = pageRange?.from ?? 1;
    if (first > totalPages) throw new ApiError(400, "Requested PDF pages are outside this document");
    const last = Math.min(pageRange?.to ?? totalPages, totalPages, first + limits.maxPages - 1);
    let size = 0, attempts = 0;
    for (let page = first; page <= last; page++) {
      const handle = await pdf.getPage(page);
      try {
        const end = Math.min(limits.maxPageCharacters, limits.maxCharacters - size);
        const content = await handle.getTextContent();
        let text = normalisePageText(content.items.map(item => item.str ?? "").join(" "));
        const nativeLength = characters(text);
        let method = text ? "pdf-text" : null;
        let confidence, ocrSkipped, ocrFailed, ocrWords;
        if (nativeLength < 24) {
          if (attempts >= limits.maxOcrPages) ocrSkipped = true;
          else {
            attempts++;
            let scan;
            try { scan = await recognise(handle, end); }
            catch { ocrFailed = true; }
            if (scan && characters(scan.text) >= Math.max(3, nativeLength + 3)) {
              text = scan.text;
              method = "ocr";
              ocrWords = scan.words;
              if (Number.isFinite(scan.confidence)) confidence = scan.confidence;
            }
          }
        }
        pages.push({page, text: text.slice(0, end), method, truncated: text.length > end,
          ...(ocrWords && {ocrWords}),
          ...(confidence === undefined ? {} : {confidence}), ...(ocrSkipped ? {ocrSkipped} : {}),
          ...(ocrFailed ? {ocrFailed} : {})});
        size += pages.at(-1).text.length;
        if (size === limits.maxCharacters) break;
      } finally { handle.cleanup(); }
    }
  } finally {
    await recognizer?.terminate();
    await task.destroy();
  }
  parentPort.postMessage({pages, totalPages});
} catch (error) {
  parentPort.postMessage({error: error instanceof ApiError ? error.message : "Unable to extract PDF text"});
}
