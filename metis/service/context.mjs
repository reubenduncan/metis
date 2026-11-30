import {timingSafeEqual} from "node:crypto";
import {owner, tokenDigest} from "./members.mjs";
import {fileBlobs} from "./blobs.mjs";

export function libraryContext(library, libraryId, ownerDigest, blobRoot) {
  const expected = Buffer.from(ownerDigest, "hex");
  return {
    library, libraryId, blobs: fileBlobs(blobRoot, libraryId),
    async authenticate(token) {
      if (!token) return null;
      if (timingSafeEqual(expected, Buffer.from(tokenDigest(token), "hex"))) return owner;
      return library.members.authenticate(token);
    }
  };
}
