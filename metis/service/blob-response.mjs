import {pipeline} from "node:stream/promises";
import {parseByteRange} from "./blob-range.mjs";
import {ApiError} from "./errors.mjs";

export async function sendBlob(blobs, digest, req, res) {
  const etag = '"' + digest + '"';
  const read = req.method === "GET";
  const requested = read && (!req.headers["if-range"] || req.headers["if-range"] === etag) ? req.headers.range : undefined;
  const parsed = requested ? parseByteRange(requested) : undefined;
  const {size, stream, range} = read && (!requested || parsed) ? await blobs.open(digest, {range: parsed})
    : await blobs.describe(digest);
  res.setHeader("etag", etag);
  res.setHeader("accept-ranges", "bytes");
  if (requested && !range) {
    res.setHeader("content-range", "bytes */" + size);
    throw new ApiError(416, "Requested byte range is unavailable");
  }
  res.setHeader("content-type", "application/octet-stream");
  res.setHeader("content-disposition", "attachment");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-length", range ? range.end - range.start + 1 : size);
  if (range) {
    res.statusCode = 206;
    res.setHeader("content-range", "bytes " + range.start + "-" + range.end + "/" + size);
  }
  if (read) await pipeline(stream, res);
  else res.end();
}
