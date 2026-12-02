import {ApiError} from "./errors.mjs";

export function libraryRow(db, id) {
  return db("metis_libraries").where({id});
}

export async function lockWritableLibrary(tx, id, {skipBusy = false} = {}) {
  const query = libraryRow(tx, id).forUpdate();
  if (skipBusy) query.skipLocked();
  const row = await query.first("cursor", "write_fence", "tracking_move", "move_sequence");
  if (!row || row.write_fence) {
    if (skipBusy) return null;
    throw new ApiError(503, "Library writes are temporarily unavailable at this location");
  }
  return row;
}

// Each caller already holds the library lock. The journal and its sequence
// advance in the transaction that made the affected records visible.
export async function recordMoveChanges(tx, library, clock, ...records) {
  if (!clock.tracking_move) return;
  let sequence = BigInt(clock.move_sequence);
  const entries = [];
  for (let offset = 0; offset < records.length; offset += 250) {
    entries.push({library, sequence: String(++sequence), records: JSON.stringify(records.slice(offset, offset + 250))});
  }
  if (entries.length) {
    await tx("metis_move_journal").insert(entries);
    await libraryRow(tx, library).update({move_sequence: String(sequence)});
  }
}
