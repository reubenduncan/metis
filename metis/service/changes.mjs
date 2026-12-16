import {createHash} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {assertEditor} from "./members.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

export const changePageSize = 100;
export const maxChangeWaitSeconds = 25;

export function parseCursor(value) {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new ApiError(400, "Invalid change cursor");
  }
  return BigInt(value);
}

export async function readChangePage(db, library, after, {through, audit = false} = {}) {
  const start = parseCursor(after);
  const checkpoint = through === undefined ? undefined : parseCursor(through);
  if (checkpoint !== undefined && start > checkpoint) {
    throw new ApiError(400, "The starting cursor must be at or before the change checkpoint");
  }
  const page = db("metis_changes").where({library}).where("cursor", ">", String(start))
    .orderBy("cursor").limit(changePageSize).select("library", "cursor", "result");
  if (checkpoint !== undefined) page.where("cursor", "<=", String(checkpoint));
  if (audit) page.select("actor");
  // Keep the head and receipts on the same statement snapshot, even for an empty page.
  const query = db("metis_libraries as current").where("current.id", library)
    .leftJoin(page.as("page"), "page.library", "current.id").orderBy("page.cursor")
    .select("current.cursor as head", "page.cursor", "page.result");
  if (audit) query.select("page.actor");
  const rows = await query;
  if (!rows.length) throw new ApiError(404, "Library not found");
  const head = BigInt(rows[0].head);
  if ((checkpoint ?? start) > head) {
    const message = checkpoint === undefined ? "The starting change cursor is ahead of this library"
      : "The requested change checkpoint is ahead of this library";
    throw new ApiError(409, message, {cursor: String(head)});
  }
  const target = checkpoint ?? head;
  const limit = start + BigInt(changePageSize);
  const end = target < limit ? target : limit;
  const receipts = rows[0].cursor === null ? [] : rows;
  if (BigInt(receipts.length) !== end - start || (receipts.length && BigInt(receipts.at(-1).cursor) !== end)) {
    throw new ApiError(409, "The change window is missing a receipt", {after: String(start), through: String(target)});
  }
  const changes = receipts.map(row => {
    const receipt = JSON.parse(row.result);
    if (receipt?.cursor !== String(row.cursor)) {
      throw new ApiError(409, "The saved change receipt has an invalid cursor", {cursor: String(row.cursor)});
    }
    return audit ? {...receipt, actor: row.actor} : receipt;
  });
  return checkpoint === undefined ? {changes} : {changes, through: String(checkpoint), next: end < checkpoint ? String(end) : null};
}

export async function appendReceipt(tx, library, clock, requestId, digest, actor, change) {
  const cursor = String(BigInt(clock.cursor) + 1n);
  const result = {...change, cursor};
  await tx("metis_libraries").where({id: library}).update({cursor});
  await tx("metis_changes").insert({library, cursor, request_id: requestId, digest, actor: actor?.id ?? null, result: JSON.stringify(result)});
  return result;
}

function payloadDigest(payload) { return createHash("sha256").update(JSON.stringify(payload)).digest("hex"); }

export async function readWriteReceipt(db, library, requestId, actor) {
  const capture = actor?.role === "capture";
  await assertEditor(db, library, actor, capture);
  const query = db("metis_changes").where({library, request_id: uuid(requestId)});
  if (capture) query.where({actor: actor.id});
  const receipt = await query.first("result");
  if (!receipt) throw new ApiError(404, "Write receipt not found");
  return JSON.parse(receipt.result);
}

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
