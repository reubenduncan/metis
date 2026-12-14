import {randomUUID} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {backup, restore} from "./backup.mjs";
import {uuid} from "./errors.mjs";
import {libraryRow, lockWritableLibrary, workerPlacements} from "./fence.mjs";
import {replayMove} from "./move-delta.mjs";

export const placements = "metis_library_placements";

async function freeze(shard, id, operation) {
  await shard.db.transaction(async tx => {
    const row = await libraryRow(tx, id).forUpdate().first("write_fence");
    if (!row || (row.write_fence && row.write_fence !== operation)) {
      throw new Error("Source is missing or fenced by another operation");
    }
    if (!row.write_fence) await libraryRow(tx, id).update({write_fence: operation});
    await tx(workerPlacements).where({library: id}).delete();
  });
}

async function destinationCopy(target, id, operation) {
  const row = await libraryRow(target.db, id).first("restore_id", "write_fence", "move_replayed");
  if (row && (row.restore_id !== operation || row.write_fence !== operation)) {
    throw new Error("Destination already contains a library with this ID");
  }
  return row;
}

async function archiveCopy(source, target, id, operation, online = false) {
  const work = await mkdtemp(join(tmpdir(), "metis-move-"));
  try {
    const archive = join(work, "archive");
    const {sequence} = await backup(source.url, id, source.storage, archive, {trackingMove: online ? operation : undefined});
    await restore(target.url, id, target.storage, archive, {moveId: operation, replayFrom: sequence});
    return sequence;
  } finally { await rm(work, {recursive: true, force: true}); }
}

async function prepareCopy(source, target, id, operation) {
  const existing = await destinationCopy(target, id, operation);
  if (existing && existing.move_replayed == null) return;
  let checkpoint = existing?.move_replayed;
  if (!existing) {
    await source.db.transaction(async tx => {
      const clock = await lockWritableLibrary(tx, id);
      if (clock.tracking_move && clock.tracking_move !== operation) throw new Error("Source is tracking another move");
      if (!clock.tracking_move) await libraryRow(tx, id).update({tracking_move: operation});
    });
    checkpoint = await archiveCopy(source, target, id, operation, true);
  }
  await replayMove(source, target, id, operation, checkpoint);
}

async function freezeAndCopy(source, target, id, operation) {
  const existing = await destinationCopy(target, id, operation);
  if (existing) {
    // A cleared checkpoint identifies a copy verified after the source fence.
    // Recovery can activate it even if the old shard is unavailable.
    if (existing.move_replayed == null) return;
    await freeze(source, id, operation);
    await replayMove(source, target, id, operation, existing.move_replayed, {frozen: true});
    return;
  }
  // Finish moves reserved by the version that made a full copy after fencing.
  await freeze(source, id, operation);
  await archiveCopy(source, target, id, operation);
}

export async function moveLibrary(control, shards, id, destination, {prepareOnly = false} = {}) {
  uuid(id);
  const target = shards.get(destination);
  if (!target) throw new Error("Unknown destination shard");

  // Reserve a destination while clients continue using the source.
  await control.transaction(async tx => {
    const query = tx(placements).where({id});
    const entry = await query.clone().forUpdate().first();
    if (!entry || entry.state === "provisioning") throw new Error("Library is not provisioned");
    if (entry.state !== "active") {
      if (entry.move_target !== destination) throw new Error("Move already reserved for another destination");
      return;
    }
    if (entry.shard === destination) return;
    const source = shards.get(entry.shard);
    if (!source) throw new Error("Unknown source shard");
    if (await libraryRow(target.db, id).first("id")) {
      throw new Error("Destination already contains a library with this ID");
    }
    await source.db.transaction(tx => lockWritableLibrary(tx, id));
    await query.update({state: "copying", move_id: randomUUID(), move_target: destination});
  });

  // The control lock serializes operators. Read-only placement lookups still
  // see the committed copying state while the snapshot and replay run.
  const prepared = await control.transaction(async tx => {
    const query = tx(placements).where({id});
    const entry = await query.clone().forUpdate().first();
    if (entry.state !== "copying" || entry.move_target !== destination) return entry.state;
    const source = shards.get(entry.shard);
    if (!source) throw new Error("Unknown source shard");
    await prepareCopy(source, target, id, entry.move_id);
    if (!prepareOnly) await query.update({state: "moving"});
    return "copying";
  });
  if (prepareOnly) return {id, shard: destination, region: target.region, state: prepared};

  // Only the tail needs to be replayed with the source fenced.
  await control.transaction(async tx => {
    const query = tx(placements).where({id});
    const entry = await query.clone().forUpdate().first();
    if (entry.state !== "moving" || entry.move_target !== destination) return;
    const source = shards.get(entry.shard);
    if (!source) throw new Error("Unknown source shard");
    await freezeAndCopy(source, target, id, entry.move_id);
    await query.update({state: "activating", shard: destination});
  });

  return control.transaction(async tx => {
    const query = tx(placements).where({id});
    const entry = await query.clone().forUpdate().first();
    if (entry.shard !== destination || !["active", "activating"].includes(entry.state)) {
      throw new Error("Placement has changed. Check the current destination");
    }
    if (entry.state === "activating") {
      // The directory has committed to the destination. The old copy stays
      // fenced. Activation can be repeated even if a process stopped here.
      await target.db.transaction(async db => {
        const row = await libraryRow(db, id).forUpdate().first("restore_id", "write_fence", "move_replayed");
        if (row?.restore_id !== entry.move_id || row.move_replayed != null ||
            (row.write_fence && row.write_fence !== entry.move_id)) {
          throw new Error("Destination is missing or fenced by another operation");
        }
        await db(workerPlacements).insert({library: id, shard: destination}).onConflict("library").merge({shard: destination});
        if (row.write_fence) await libraryRow(db, id).update({write_fence: null});
      });
      await query.update({state: "active", move_id: null, move_target: null});
    }
    return {id, shard: destination, region: target.region};
  });
}
