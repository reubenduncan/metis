import {ApiError} from "./errors.mjs";

const defaults = {
  METIS_UPLOAD_CONCURRENCY: 16,
  METIS_LIBRARY_UPLOAD_CONCURRENCY: 4,
  METIS_UPLOAD_STAGING_BYTES: 2 * 1024 ** 3,
  METIS_LIBRARY_UPLOAD_STAGING_BYTES: 512 * 1024 ** 2
};

export function uploadAdmissionSettings(env = process.env, hosted = false) {
  if (!hosted && Object.keys(defaults).every(name => !env[name])) return null;
  function limit(name) {
    const value = Number(env[name] || defaults[name]);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(name + " must be a positive integer");
    return value;
  }
  return {
    gateway: {count: limit("METIS_UPLOAD_CONCURRENCY"), bytes: limit("METIS_UPLOAD_STAGING_BYTES")},
    library: {count: limit("METIS_LIBRARY_UPLOAD_CONCURRENCY"), bytes: limit("METIS_LIBRARY_UPLOAD_STAGING_BYTES")}
  };
}

export function uploadAdmission(limits) {
  if (!limits) return null;
  const active = {count: 0, bytes: 0};
  const libraries = new Map();
  const rejected = {library: 0, gateway: 0};

  function hasRoom(current, limit, bytes) {
    return current.count < limit.count && bytes <= limit.bytes - current.bytes;
  }

  function busy(capacity) {
    rejected[capacity]++;
    throw new ApiError(429, "Attachment upload capacity is busy", {capacity, retryAfter: 1});
  }

  async function admit(library, contentLength, endpointBytes, work) {
    const maxBytes = Math.min(endpointBytes, limits.gateway.bytes, limits.library.bytes);
    // A streamed body without a length can use the entire per-upload allowance.
    const bytes = contentLength === undefined ? maxBytes : Number(contentLength);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxBytes) {
      throw new ApiError(413, "Attachment exceeds the upload size limit", {maxBytes});
    }
    const current = libraries.get(library) ?? {count: 0, bytes: 0};
    if (!hasRoom(current, limits.library, bytes)) busy("library");
    if (!hasRoom(active, limits.gateway, bytes)) busy("gateway");
    libraries.set(library, current);
    current.count++;
    current.bytes += bytes;
    active.count++;
    active.bytes += bytes;
    try { return await work(bytes); }
    finally {
      // Hold the reservation until storage has finished publishing or cleaning up.
      active.count--;
      active.bytes -= bytes;
      current.count--;
      current.bytes -= bytes;
      if (!current.count) libraries.delete(library);
    }
  }

  return {admit, snapshot: () => ({...active, capacity: limits.gateway, rejected: {...rejected}})};
}
