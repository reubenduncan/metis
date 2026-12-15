import {Readable} from "node:stream";
import {buffer} from "node:stream/consumers";
import {ApiError} from "./errors.mjs";

export const capturePdfLimit = 32 * 1024 * 1024;
export const attachmentPdfLimit = 64 * 1024 * 1024;
export const pdfHeaderBytes = 1024;
export const hasPdfHeader = prefix => prefix.includes("%PDF-");

export async function storedPdfHeader(blobs, digest) {
  try {
    const file = await blobs.describe(digest);
    if (!file.size) return false;
    const prefix = await buffer(await file.stream({start: 0, end: Math.min(file.size, pdfHeaderBytes) - 1}));
    return hasPdfHeader(prefix);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return false;
    throw error;
  }
}

export function pdfUploadName(header, defaultName = "Captured document") {
  if (header === undefined) return defaultName + ".pdf";
  try {
    const decoded = decodeURIComponent(header).normalize("NFC");
    const clean = decoded.replace(/[\p{Cc}\p{Cf}/\\]/gu, " ").trim().replace(/\.pdf$/i, "").trim();
    return (Array.from(clean).slice(0, 175).join("") || defaultName) + ".pdf";
  } catch { throw new ApiError(400, "Invalid PDF filename"); }
}

export function pdfUploadBody(req, limit = capturePdfLimit) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/pdf") {
    throw new ApiError(415, "Expected an application/pdf request body");
  }
  return checkedPdfBody(req.iterator({destroyOnReturn: false}), limit, Number(req.headers["content-length"]), limit === capturePdfLimit);
}

export function checkedPdfBody(input, limit, length, captured = false) {
  const label = captured ? "Captured PDF exceeds 32 MiB" : limit === attachmentPdfLimit ? "PDF exceeds 64 MiB" : "PDF exceeds the upload size limit";
  const tooLarge = () => new ApiError(413, label, {maxBytes: limit});
  if (length > limit) throw tooLarge();
  async function* verified() {
    let size = 0, pending = [], verifiedHeader = false;
    function checkHeader() {
      const prefix = Buffer.concat(pending, Math.min(size, pdfHeaderBytes));
      if (!hasPdfHeader(prefix)) throw new ApiError(422, captured ? "Captured file does not have a PDF header" : "The file does not have a PDF header");
    }
    for await (const chunk of input) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      if (verifiedHeader) yield chunk;
      else {
        pending.push(chunk);
        if (size < pdfHeaderBytes) continue;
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
