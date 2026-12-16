import {randomUUID, createHash} from "node:crypto";
import {createReadStream, createWriteStream} from "node:fs";
import {mkdir, link, opendir, stat, unlink} from "node:fs/promises";
import {join} from "node:path";
import {Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {resolveByteRange} from "./blob-range.mjs";
import {ApiError, uuid} from "./errors.mjs";

export const blobUploadLimit = 512 * 1024 * 1024;

export function attachmentDigest(digest) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new ApiError(400, "Invalid SHA-256 digest");
  return digest;
}

export async function withCheckedUpload(dir, digest, input, publish, maxBytes = blobUploadLimit) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  const temp = join(dir, ".upload-" + randomUUID());
  const hash = createHash("sha256");
  let size = 0;
  const check = new Transform({
    transform(chunk, encoding, next) {
      size += chunk.length;
      if (size > maxBytes) return next(new ApiError(413,
        maxBytes === blobUploadLimit ? "Attachment exceeds 512 MiB" : "Attachment exceeds the upload size limit", {maxBytes}));
      hash.update(chunk);
      next(null, chunk);
    }
  });
  try {
    await pipeline(input, check, createWriteStream(temp, {flags: "wx", mode: 0o600, flush: true}));
    const actual = hash.digest("hex");
    if (digest !== undefined && actual !== digest) throw new ApiError(422, "Attachment checksum mismatch");
    await publish(temp, size, actual);
    return {digest: actual, size};
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function verifyAttachment(stream, digest) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new ApiError(409, "Stored attachment checksum mismatch");
}

export function libraryBlobs(storage, scope) {
  return typeof storage === "string" ? fileBlobs(storage, scope) : storage.forLibrary(scope);
}

export function fileBlobs(root, scope) {
  const dir = join(root, uuid(scope));
  const filename = digest => join(dir, attachmentDigest(digest));
  async function describe(digest) {
    const file = filename(digest);
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new ApiError(404, "Attachment not found");
      return {size: info.size, stream: options => createReadStream(file, options)};
    } catch (error) {
      if (error.code === "ENOENT") throw new ApiError(404, "Attachment not found");
      throw error;
    }
  }
  return {
    async *list() {
      let entries;
      try { entries = await opendir(dir); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!entries) return;
      for await (const entry of entries) {
        if (entry.name.startsWith(".upload-")) continue;
        if (!entry.isFile()) throw new Error("Unexpected attachment directory entry");
        yield entry.name;
      }
    },
    async put(digest, input, publish = commit => commit(), maxBytes) {
      if (digest !== undefined) attachmentDigest(digest);
      return withCheckedUpload(dir, digest, input, async (temp, size, actual) => {
        const destination = filename(actual);
        await publish(async () => {
          try {
            await link(temp, destination);
            return true;
          }
          catch (error) {
            if (error.code !== "EEXIST") throw error;
            await verifyAttachment(createReadStream(destination), actual);
            return false;
          }
        }, size, actual);
      }, maxBytes);
    },
    describe,
    async replicationStatus(digest, {size, signal} = {}) {
      try {
        const file = await describe(digest);
        if (size !== undefined && file.size !== size) throw new ApiError(409, "Stored attachment length mismatch");
        await verifyAttachment(file.stream({signal}), digest);
        return {hasQuorum: true, degraded: false};
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        return {hasQuorum: false, degraded: true};
      }
    },
    async open(digest, {range} = {}) {
      const file = await describe(digest);
      const resolved = range && resolveByteRange(range, file.size);
      if (range && !resolved) return {size: file.size};
      return {size: file.size, stream: file.stream(resolved), ...(resolved && {range: resolved})};
    }
  };
}
