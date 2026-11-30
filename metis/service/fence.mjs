import {ApiError} from "./errors.mjs";

export function libraryRow(db, id) {
  return db("metis_libraries").where({id});
}

export async function lockWritableLibrary(tx, id) {
  const row = await libraryRow(tx, id).forUpdate().first("cursor", "write_fence", "tracking_move", "move_sequence");
  if (!row || row.write_fence) throw new ApiError(503, "Library writes are temporarily unavailable at this location");
  return row;
}

// Each caller already holds the library lock. The journal and its sequence
// advance in the transaction that made the affected records visible.
export async function recordMoveChanges(tx, library, clock, ...records) {
  if (!clock.tracking_move) return;
  const sequence = String(BigInt(clock.move_sequence) + 1n);
  await tx("metis_move_journal").insert({library, sequence, records: JSON.stringify(records)});
  await libraryRow(tx, library).update({move_sequence: sequence});
}
