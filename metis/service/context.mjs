import {createHmac, timingSafeEqual} from "node:crypto";
import {owner, tokenDigest} from "./members.mjs";
import {libraryBlobs} from "./blobs.mjs";

export function socketCredential(message) {
  if (message?.type !== "auth") return false;
  if (message.sessionId !== undefined) {
    return message.token === undefined && typeof message.sessionId === "string" && /^[a-f0-9]{64}$/.test(message.sessionId);
  }
  return typeof message.token === "string" && message.token.length >= 32 && message.token.length <= 4096;
}

export async function authenticateBearer(context, identity, token) {
  return await identity?.authenticateDesktop?.(context, token) ?? await context?.authenticate(token);
}

export function authenticateSocket(context, identity, req, message) {
  return message.sessionId ? identity?.authenticate(req, context, message.sessionId, {socket: true}) : authenticateBearer(context, identity, message.token);
}

export function libraryContext(library, libraryId, ownerDigest, storage) {
  const expected = Buffer.from(ownerDigest, "hex");
  return {
    library, libraryId, blobs: libraryBlobs(storage, libraryId),
    signArxivOffer(encoded) {
      return createHmac("sha256", expected).update("metis-arxiv-offer-v1\0").update(encoded).digest("base64url");
    },
    signDiscoveryOffer(encoded) {
      return createHmac("sha256", expected).update("metis-discovery-offer-v1\0").update(encoded).digest("base64url");
    },
    async authenticate(token) {
      if (!token) return null;
      if (timingSafeEqual(expected, Buffer.from(tokenDigest(token), "hex"))) return owner;
      return library.members.authenticate(token);
    }
  };
}
