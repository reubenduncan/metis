import {createRequire} from "node:module";
import {accessSync, constants, createReadStream} from "node:fs";
import {stat} from "node:fs/promises";
import {createHash} from "node:crypto";
import {dirname, isAbsolute, join} from "node:path";
import {addAbortSignal} from "node:stream";
import {Worker} from "node:worker_threads";

export const pdfLimits = Object.freeze({maxBytes: 32 * 1024 * 1024, maxPages: 200,
  maxOcrPages: 12, maxPageCharacters: 32768, maxCharacters: 512000});
const require = createRequire(import.meta.url);
const extractionVersion = 1;
const modelDigests = new Map();

export function ocrSettings(env = process.env) {
  const languages = (env.METIS_OCR_LANGUAGES ?? "eng").split(",").map(value => value.trim());
  const custom = env.METIS_OCR_DATA_DIR;
  if (languages.length > 3 || new Set(languages).size !== languages.length ||
      languages.some(language => !/^[a-z][a-z0-9_]{1,15}$/.test(language)) ||
      (custom ? !isAbsolute(custom) : languages.length !== 1 || languages[0] !== "eng")) {
    throw new Error("Configure up to three local OCR languages and an absolute trained data directory");
  }
  const dataDir = custom ?? join(dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");
  for (const language of languages) {
    try { accessSync(join(dataDir, language + ".traineddata.gz"), constants.R_OK); }
    catch { throw new Error("Local OCR data is missing for " + language); }
  }
  return {languages, dataDir};
}

async function trainedDataDigest(path) {
  const {size, ino, mtimeMs, ctimeMs} = await stat(path);
  const identity = [size, ino, mtimeMs, ctimeMs].join(":");
  let entry = modelDigests.get(path);
  if (entry?.identity !== identity) {
    const digest = (async () => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(path)) hash.update(bytes);
      return hash.digest("hex");
    })();
    entry = {identity, digest};
    modelDigests.set(path, entry);
    digest.catch(() => { if (modelDigests.get(path) === entry) modelDigests.delete(path); });
  }
  return entry.digest;
}

export async function pdfExtractionProfile({languages, dataDir}) {
  const trainedData = await Promise.all(languages.map(language => trainedDataDigest(join(dataDir, language + ".traineddata.gz"))));
  return createHash("sha256").update(JSON.stringify([extractionVersion, pdfLimits, languages, trainedData,
    require("pdfjs-dist/package.json").version, require("tesseract.js/package.json").version])).digest("hex");
}

export async function extractPdf(blobs, digest, signal, ocr, pageRange, {locateOcr = false} = {}) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
  let worker;
  const stop = () => { void worker?.terminate(); };
  deadline.addEventListener("abort", stop, {once: true});
  try {
    const {stream, size} = await blobs.open(digest);
    if (size > pdfLimits.maxBytes) {
      stream.destroy();
      throw new Error("PDF exceeds the research worker limit");
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of addAbortSignal(deadline, stream)) {
      total += chunk.length;
      if (total > pdfLimits.maxBytes) throw new Error("PDF exceeds the research worker limit");
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(Buffer.concat(chunks, total));
    deadline.throwIfAborted();
    worker = new Worker(new URL("./passages.mjs", import.meta.url), {workerData: {bytes, ocr, limits: pdfLimits, pageRange, locateOcr},
      transferList: [bytes.buffer], execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 256}});
    return await new Promise((resolve, reject) => {
      worker.once("message", result => result.error ? reject(new Error(result.error)) : resolve(result));
      worker.once("error", () => reject(new Error("PDF worker failed")));
      worker.once("exit", () => reject(new Error("PDF extraction interrupted")));
    });
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error("PDF extraction timed out");
    throw error;
  } finally {
    deadline.removeEventListener("abort", stop);
    await worker?.terminate();
  }
}
