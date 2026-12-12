import {ApiError} from "./errors.mjs";

export async function readBytes(req, maxBytes) {
  if (Number(req.headers["content-length"]) > maxBytes) throw new ApiError(413, "Request exceeds size limit");
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxBytes) throw new ApiError(413, "Request exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function readBody(req, maxBytes = 2_200_000) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new ApiError(415, "Expected application/json");
  }
  const bytes = await readBytes(req, maxBytes);
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ApiError(400, "Invalid JSON object");
  }
}
