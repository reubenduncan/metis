import {timingSafeEqual} from "node:crypto";
import {owner, tokenDigest} from "./members.mjs";
import {libraryBlobs} from "./blobs.mjs";

export function libraryContext(library, libraryId, ownerDigest, storage) {
  const expected = Buffer.from(ownerDigest, "hex");
  return {
    library, libraryId, blobs: libraryBlobs(storage, libraryId),
    async authenticate(token) {
      if (!token) return null;
      if (timingSafeEqual(expected, Buffer.from(tokenDigest(token), "hex"))) return owner;
      return library.members.authenticate(token);
    }
  };
}
