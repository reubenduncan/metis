import {randomUUID} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {backup, restore} from "./backup.mjs";
import {uuid} from "./errors.mjs";
import {libraryRow, lockWritableLibrary} from "./fence.mjs";

export const placements = "metis_library_placements";

async function freeze(shard, id, operation) {
  await shard.db.transaction(async tx => {
    const row = await libraryRow(tx, id).forUpdate().first("write_fence");
    if (!row || (row.write_fence && row.write_fence !== operation)) {
      throw new Error("Source is missing or fenced by another operation");
    }
    if (!row.write_fence) await libraryRow(tx, id).update({write_fence: operation});
  });
}

async function freezeAndCopy(source, target, id, operation) {
  const existing = await libraryRow(target.db, id).first("restore_id", "write_fence");
  if (existing) {
    // Restore inserts this marker with all verified records after the source
    // was fenced. Recovery can use the copy even if the source is unavailable.
    if (existing.restore_id === operation && existing.write_fence === operation) return;
    throw new Error("Destination already contains a library with this ID");
  }
  await freeze(source, id, operation);
  const work = await mkdtemp(join(tmpdir(), "metis-move-"));
  try {
    const archive = join(work, "archive");
    await backup(source.url, id, source.blobRoot, archive);
    await restore(target.url, id, target.blobRoot, archive, {moveId: operation});
  } finally { await rm(work, {recursive: true, force: true}); }
}

export async function moveLibrary(control, shards, id, destination) {
  uuid(id);
  const target = shards.get(destination);
  if (!target) throw new Error("Unknown destination shard");

  // Publish the maintenance state separately so every gateway stops routing
  // new requests before the source is fenced and copied.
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
    await query.update({state: "moving", move_id: randomUUID(), move_target: destination});
  });

  // A control row lock serializes operators. Shard locks protect data even
  // when a gateway or worker resolved the old location before maintenance.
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
        const row = await libraryRow(db, id).forUpdate().first("restore_id", "write_fence");
        if (row?.restore_id !== entry.move_id || (row.write_fence && row.write_fence !== entry.move_id)) {
          throw new Error("Destination is missing or fenced by another operation");
        }
        if (row.write_fence) await libraryRow(db, id).update({write_fence: null});
      });
      await query.update({state: "active", move_id: null, move_target: null});
    }
    return {id, shard: destination, region: target.region};
  });
}
