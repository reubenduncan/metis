import {pipeline} from "node:stream/promises";
import {ApiError} from "./errors.mjs";

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  if (!match[1]) return last ? {start: Math.max(0, size - last), end: size - 1} : null;
  if (first >= size || (match[2] && last < first)) return null;
  return {start: first, end: match[2] ? Math.min(last, size - 1) : size - 1};
}

export async function sendBlob(blobs, digest, req, res) {
  const {size, stream} = await blobs.describe(digest);
  const etag = '"' + digest + '"';
  res.setHeader("etag", etag);
  res.setHeader("accept-ranges", "bytes");
  let range;
  if (req.method === "GET" && req.headers.range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
    range = byteRange(req.headers.range, size);
    if (!range) {
      res.setHeader("content-range", "bytes */" + size);
      throw new ApiError(416, "Requested byte range is unavailable");
    }
  }
  const body = req.method === "GET" ? await stream(range) : null;
  res.setHeader("content-type", "application/octet-stream");
  res.setHeader("content-disposition", "attachment");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-length", range ? range.end - range.start + 1 : size);
  if (range) {
    res.statusCode = 206;
    res.setHeader("content-range", "bytes " + range.start + "-" + range.end + "/" + size);
  }
  if (body) await pipeline(body, res);
  else res.end();
}
