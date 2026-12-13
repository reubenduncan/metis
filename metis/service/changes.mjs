import {createHash} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {assertEditor} from "./members.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

export function parseCursor(value) {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new ApiError(400, "Invalid change cursor");
  }
  return BigInt(value);
}

export async function appendReceipt(tx, library, clock, requestId, digest, actor, change) {
  const cursor = String(BigInt(clock.cursor) + 1n);
  const result = {...change, cursor};
  await tx("metis_libraries").where({id: library}).update({cursor});
  await tx("metis_changes").insert({library, cursor, request_id: requestId, digest, actor: actor?.id ?? null, result: JSON.stringify(result)});
  return result;
}

function payloadDigest(payload) { return createHash("sha256").update(JSON.stringify(payload)).digest("hex"); }

async function readReceipt(connection, library, requestId, digest, actor, capture) {
  const prior = await connection("metis_changes").where({library, request_id: requestId}).first();
  if (!prior) return null;
  if (prior.digest !== digest) throw new ApiError(409, "Idempotency key reused with different content");
  if (capture && prior.actor !== (actor?.id ?? null)) throw new ApiError(409, "Idempotency key is already in use");
  return JSON.parse(prior.result);
}

export function priorLibraryChange(db, library, requestId, payload) {
  return readReceipt(db, library, uuid(requestId), payloadDigest(payload));
}

export function libraryChange(db, library, requestId, payload, actor, apply, {
  capture = false, journal = result => ["items", result.id]
} = {}) {
  uuid(requestId);
  const digest = payloadDigest(payload);
  return db.transaction(async tx => {
    const clock = await lockWritableLibrary(tx, library);
    await assertEditor(tx, library, actor, capture);
    const prior = await readReceipt(tx, library, requestId, digest, actor, capture);
    if (prior) return prior;

    const records = [];
    const change = await apply(tx, (...keys) => records.push(keys));
    const result = await appendReceipt(tx, library, clock, requestId, digest, actor, change);
    const primary = journal ? [journal(result)] : [];
    await recordMoveChanges(tx, library, clock, ...primary, ["changes", result.cursor], ...records);
    return result;
  });
}
