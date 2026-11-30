import {randomUUID, createHash} from "node:crypto";
import {createReadStream, createWriteStream} from "node:fs";
import {mkdir, link, stat, unlink} from "node:fs/promises";
import {join} from "node:path";
import {Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {ApiError, uuid} from "./library.mjs";

export function fileBlobs(root, scope) {
  const dir = join(root, uuid(scope));
  function filename(digest) {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new ApiError(400, "Invalid SHA-256 digest");
    return join(dir, digest);
  }
  async function describe(digest) {
    const file = filename(digest);
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new ApiError(404, "Attachment not found");
      return {size: info.size, stream: range => createReadStream(file, range)};
    } catch (error) {
      if (error.code === "ENOENT") throw new ApiError(404, "Attachment not found");
      throw error;
    }
  }
  return {
    async put(digest, input, publish = commit => commit()) {
      const destination = filename(digest);
      await mkdir(dir, {recursive: true, mode: 0o700});
      const temp = join(dir, ".upload-" + randomUUID());
      const hash = createHash("sha256");
      let size = 0;
      const check = new Transform({
        transform(chunk, encoding, next) {
          size += chunk.length;
          if (size > 512 * 1024 * 1024) return next(new ApiError(413, "Attachment exceeds 512 MiB"));
          hash.update(chunk);
          next(null, chunk);
        }
      });
      try {
        await pipeline(input, check, createWriteStream(temp, {flags: "wx", mode: 0o600, flush: true}));
        if (hash.digest("hex") !== digest) throw new ApiError(422, "Attachment checksum mismatch");
        await publish(async () => {
          try { await link(temp, destination); }
          catch (error) {
            if (error.code !== "EEXIST") throw error;
            const existing = createHash("sha256");
            for await (const chunk of createReadStream(destination)) existing.update(chunk);
            if (existing.digest("hex") !== digest) throw new ApiError(409, "Stored attachment checksum mismatch");
          }
        });
        return {digest, size};
      } finally {
        await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    },
    describe,
    async open(digest) {
      const file = await describe(digest);
      return {size: file.size, stream: file.stream()};
    }
  };
}
