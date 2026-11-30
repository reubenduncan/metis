import {Readable} from "node:stream";
import {ApiError} from "./errors.mjs";

export const capturePdfLimit = 32 * 1024 * 1024;

export function capturedPdfName(header) {
  if (header === undefined) return "Captured document.pdf";
  try {
    const decoded = decodeURIComponent(header).normalize("NFC");
    const clean = decoded.replace(/[\p{Cc}\p{Cf}/\\]/gu, " ").trim().replace(/\.pdf$/i, "").trim();
    return (Array.from(clean).slice(0, 175).join("") || "Captured document") + ".pdf";
  } catch { throw new ApiError(400, "Invalid PDF filename"); }
}

export function capturedPdfBody(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/pdf") {
    throw new ApiError(415, "Expected an application/pdf request body");
  }
  if (Number(req.headers["content-length"]) > capturePdfLimit) throw new ApiError(413, "Captured PDF exceeds 32 MiB");
  async function* verified() {
    let size = 0, pending = [], verifiedHeader = false;
    function checkHeader() {
      const prefix = Buffer.concat(pending, Math.min(size, 1024));
      if (!prefix.includes("%PDF-")) throw new ApiError(422, "Captured file does not have a PDF header");
    }
    for await (const chunk of req.iterator({destroyOnReturn: false})) {
      size += chunk.length;
      if (size > capturePdfLimit) throw new ApiError(413, "Captured PDF exceeds 32 MiB");
      if (verifiedHeader) yield chunk;
      else {
        pending.push(chunk);
        if (size < 1024) continue;
        checkHeader();
        yield* pending;
        pending = [];
        verifiedHeader = true;
      }
    }
    if (!verifiedHeader) {
      checkHeader();
      yield* pending;
    }
  }
  return Readable.from(verified(), {objectMode: false});
}
