import {parentPort, workerData} from "node:worker_threads";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";

try {
  const task = getDocument({data: workerData.bytes, isEvalSupported: false, useSystemFonts: false,
    disableFontFace: true, stopAtErrors: true, verbosity: 0});
  const pdf = await task.promise;
  const pages = [];
  try {
    let size = 0;
    for (let page = 1; page <= Math.min(pdf.numPages, 200); page++) {
      const handle = await pdf.getPage(page);
      const content = await handle.getTextContent();
      const text = content.items.map(item => item.str ?? "").join(" ").replace(/\s+/gu, " ").trim();
      pages.push({page, text: text.slice(0, 32768), truncated: text.length > 32768});
      handle.cleanup();
      size += pages.at(-1).text.length;
      if (size >= 512000) break;
    }
    parentPort.postMessage({pages, totalPages: pdf.numPages});
  } finally { await task.destroy(); }
} catch { parentPort.postMessage({error: "Unable to extract PDF text"}); }
