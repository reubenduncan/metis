import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {Worker} from "node:worker_threads";
import {bibliographyTextBytes} from "../citations/bibliography.mjs";
import {ApiError} from "./errors.mjs";

const maxParsers = 2;
const parserTimeoutMs = 20000;
let parsers = 0;

function checkFormat(format) {
  if (!["ris", "bibtex"].includes(format)) throw new ApiError(400, "Choose RIS or BibTeX.");
}

export async function parseBibliography(format, request, response, readBytes) {
  checkFormat(format);
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "text/plain") {
    throw new ApiError(415, "Send the bibliography as UTF-8 text/plain.");
  }
  if (parsers >= maxParsers) {
    response.setHeader("retry-after", "2");
    throw new ApiError(429, "Bibliography conversion is busy. Try again shortly.");
  }
  parsers++;
  let worker, timer, closed;
  try {
    const bytes = await readBytes(request, bibliographyTextBytes);
    let text;
    try { text = new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
    catch { throw new ApiError(422, "The bibliography must use UTF-8 encoding."); }
    if (response.destroyed) return;
    worker = new Worker(new URL("../citations/interchange-worker.mjs", import.meta.url), {
      workerData: {format, text}, resourceLimits: {maxOldGenerationSizeMb: 384}
    });
    const result = await new Promise((resolve, reject) => {
      closed = () => resolve(null);
      timer = setTimeout(() => reject(new ApiError(422, "The bibliography exceeds the conversion time limit.")), parserTimeoutMs);
      response.once("close", closed);
      worker.once("message", resolve);
      worker.once("error", () => reject(new ApiError(422, "The bibliography exceeds the conversion limits.")));
      worker.once("exit", () => resolve(null));
    });
    if (response.destroyed) return;
    if (!result) throw new ApiError(422, "No readable bibliography. Check that the file is valid and contains at most 50,000 references.");
    return result;
  } finally {
    clearTimeout(timer);
    if (closed) response.off("close", closed);
    if (worker) await worker.terminate();
    parsers--;
  }
}

export async function exportBibliography(format, library, response) {
  checkFormat(format);
  const {interchangePage, conversionReport} = await import("../citations/interchange.mjs");
  const report = conversionReport(), usedKeys = new Set();
  async function* document() {
    let after = null, first = true;
    yield '{"parts":[';
    do {
      const page = await library.bibliography(after);
      if (page.items.length) {
        const text = interchangePage(format, page.items, report, usedKeys);
        yield (first ? "" : ",") + JSON.stringify(text);
        first = false;
      }
      after = page.next;
    } while (after);
    yield '],"report":' + JSON.stringify(report) + "}";
  }
  await pipeline(Readable.from(document()), response);
}
