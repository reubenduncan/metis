import {archiveTables, copyBlob, indexRestoredItem, referencedBlobs, resetJobLease} from "./backup.mjs";
import {libraryBlobs, verifyAttachment} from "./blobs.mjs";
import {ApiError} from "./errors.mjs";
import {libraryRow} from "./fence.mjs";
import {activeInstitutionalSessionRows} from "./members.mjs";
import {indexExtractedPages} from "./pdf-search.mjs";
import {enqueueAttachmentRepair} from "./attachment-repairs.mjs";

const batchSize = 48;

async function readDelta(source, library, moveId, after, {frozen, through}) {
  return source.transaction(async tx => {
    const state = await libraryRow(tx, library).first("tracking_move", "move_sequence", "cursor", "write_fence");
    if (state?.tracking_move !== moveId || (frozen && state.write_fence !== moveId)) {
      throw new Error("Source library is unavailable for this move");
    }
    const head = BigInt(state.move_sequence);
    through ??= head;
    if (after > through || through > head || (frozen && through !== head)) {
      throw new Error("Move journal does not match the source checkpoint");
    }
    const journal = await tx("metis_move_journal").where({library}).where("sequence", ">", String(after))
      .where("sequence", "<=", String(through))
      .orderBy("sequence").limit(batchSize);
    const records = new Map(), files = new Set();
    let sequence = after;
    for (const entry of journal) {
      if (BigInt(entry.sequence) !== ++sequence) throw new Error("Move journal sequence gap");
      for (const [name, ...key] of JSON.parse(entry.records)) {
        if (name === "blobs") {
          files.add(key[0]);
          continue;
        }
        if (!Object.hasOwn(archiveTables, name)) throw new Error("Unknown move journal record");
        if (!records.has(name)) records.set(name, new Map());
        records.get(name).set(JSON.stringify(key), key);
      }
    }
    if (sequence > through || (journal.length < batchSize && sequence !== through)) {
      throw new Error("Move journal does not match the source checkpoint");
    }

    // Use a single snapshot for the journal and the rows it identifies.
    // A later batch can safely replace an overlapping row with its newer state.
    const tables = [];
    for (const [name, {key, columns}] of Object.entries(archiveTables)) {
      if (!records.has(name)) continue;
      const keys = [...records.get(name).values()];
      const query = tx("metis_" + name).where({library}).select(columns);
      const rows = name === "collection_items"
        ? await query.whereIn(["collection", "item"], keys)
        : await query.whereIn(key, keys.map(parts => parts[0]));
      if (name !== "collection_items" && rows.length !== keys.length) throw new Error("A tracked library record is missing");
      for (const row of rows) {
        if (name === "items") row.trashed = Boolean(row.trashed);
        if (name === "research_controls") row.external_discovery = Boolean(row.external_discovery);
        if (name === "webhook_subscriptions") row.enabled = Boolean(row.enabled);
        for (const digest of referencedBlobs(name, row)) files.add(digest);
      }
      tables.push({name, key, columns, keys, rows});
    }
    return {through, sequence, tables, files, cursor: String(state.cursor)};
  }, {isolationLevel: "repeatable read"});
}

async function applyDelta(target, library, moveId, after, delta, repairs) {
  await target.transaction(async tx => {
    const current = await libraryRow(tx, library).forUpdate().first("restore_id", "write_fence", "move_replayed", "cursor");
    if (current?.restore_id !== moveId || current.write_fence !== moveId ||
        current.move_replayed == null || BigInt(current.move_replayed) !== after) {
      throw new Error("Destination move checkpoint has changed");
    }
    let cursor = BigInt(current.cursor);
    for (const {name, key, columns, keys, rows} of delta.tables) {
      const table = "metis_" + name;
      if (name === "collection_items") {
        // Membership can be removed, then recreated with a new row ID.
        await tx(table).where({library}).whereIn(["collection", "item"], keys).delete();
        if (rows.length) await tx(table).insert(rows.map(row => ({...row, library})));
        continue;
      }
      if (name === "changes") rows.sort((a, b) => BigInt(a.cursor) < BigInt(b.cursor) ? -1 : 1);
      for (const row of rows) {
        if (name === "jobs") resetJobLease(row);
        if (name === "changes") {
          const received = BigInt(row.cursor);
          if (received > cursor && received !== ++cursor) throw new Error("Change cursor gap during move");
        }
        await tx(table).insert({...row, library}).onConflict(["library", key]).merge(columns.filter(column => column !== key));
        if (name === "jobs") await indexExtractedPages(tx, library, row);
        if (name === "items") {
          await tx("metis_item_tags").where({library, item: row.id}).delete();
          await indexRestoredItem(tx, library, row, {replace: true});
        }
      }
    }
    for (const digest of repairs) await enqueueAttachmentRepair(tx, library, digest);
    await libraryRow(tx, library).update({move_replayed: String(delta.sequence), cursor: String(cursor)});
  });
}

async function ensureBlob(source, target, digest) {
  if (target.replicationStatus) {
    const state = await target.replicationStatus(digest);
    if (state.hasQuorum) return state.degraded;
    let degraded;
    await copyBlob(source, target, digest, async commit => { degraded = (await commit()).degraded; });
    return degraded;
  }
  try {
    const {stream} = await target.open(digest);
    await verifyAttachment(stream, digest);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    await copyBlob(source, target, digest);
  }
}

async function finishMove(source, target, library, moveId, after, cursor) {
  await target.transaction(async tx => {
    const placement = libraryRow(tx, library).where({restore_id: moveId, write_fence: moveId,
      move_replayed: String(after), cursor});
    if (!await placement.clone().forUpdate().first("id")) throw new Error("Destination did not reach the frozen source checkpoint");

    // Session records come directly from the fenced source. The destination
    // checkpoint and the sessions commit together so activation is retryable.
    const sessions = activeInstitutionalSessionRows(source, library).orderBy("digest").limit(250);
    let last;
    for (;;) {
      const page = sessions.clone();
      if (last !== undefined) page.where("digest", ">", last);
      const rows = await page;
      if (!rows.length) break;
      await tx("metis_member_sessions").insert(rows.map(row => ({...row, library})));
      last = rows.at(-1).digest;
    }
    await placement.update({move_replayed: null});
  });
}

export async function replayMove(source, target, library, moveId, checkpoint, {frozen = false} = {}) {
  let after = BigInt(checkpoint);
  let through;
  const from = libraryBlobs(source.storage, library), to = libraryBlobs(target.storage, library);
  for (;;) {
    const delta = await readDelta(source.db, library, moveId, after, {frozen, through});
    through = delta.through;
    if (delta.sequence !== after) {
      const repairs = [];
      for (const digest of delta.files) if (await ensureBlob(from, to, digest)) repairs.push(digest);
      await applyDelta(target.db, library, moveId, after, delta, repairs);
      after = delta.sequence;
    }
    if (after === through) {
      if (frozen) await finishMove(source.db, target.db, library, moveId, after, delta.cursor);
      return;
    }
  }
}
