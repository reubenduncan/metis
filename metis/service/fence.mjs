import {ApiError} from "./errors.mjs";
import {signalMysqlLive} from "./mysql-notifications.mjs";

export const workerPlacements = "metis_worker_placements";

export function libraryRow(db, id) {
  return db("metis_libraries").where({id});
}

export function writableShardLibraries(db, shard, after, limit = 16) {
  const library = workerPlacements + ".library";
  const query = db(workerPlacements).join("metis_libraries", "metis_libraries.id", library)
    .where({shard}).whereNull("metis_libraries.write_fence").orderBy(library).limit(limit);
  if (after !== undefined) query.where(library, ">", after);
  return query;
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
  if (tx.client.config.client === "mysql2") {
    const notes = new Set(records.filter(([table]) => table === "notes").map(([, id]) => id));
    if (notes.size) await signalMysqlLive(tx, library, "notes", notes.size === 1 ? notes.values().next().value : null);
    if (records.some(([table]) => table === "members")) await signalMysqlLive(tx, library, "access");
  }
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
