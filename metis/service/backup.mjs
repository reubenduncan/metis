import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdir, open, readFile, rm, writeFile} from "node:fs/promises";
import {homedir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";
import {database} from "./database.mjs";
import {fileBlobs, libraryBlobs} from "./blobs.mjs";
import {ApiError, isUuid, uuid} from "./errors.mjs";
import {canonicalIds} from "./duplicates.mjs";
import {verifyCollectionTree} from "./collections.mjs";
import {tagRows} from "./tags.mjs";
import {indexItem} from "./identifiers.mjs";
import {lockWritableLibrary} from "./fence.mjs";
import {indexExtractedPages, updatePdfLinks} from "./pdf-search.mjs";
import {indexReference} from "./reference-search.mjs";
import {indexZoteroLinks} from "./zotero-links.mjs";
import {validArchivedResearchControls} from "./research-controls.mjs";
import {archivedWebhook} from "./webhooks.mjs";
import {commitAttachment} from "./attachment-repairs.mjs";
import {signalMysqlLive} from "./mysql-notifications.mjs";
import {aliasTable, validArchivedAliasIdentifier} from "./reference-aliases.mjs";

// Explicit versioned field lists prevent an archive from selecting SQL identifiers.
export const archiveTables = {
  items: {key: "id", columns: ["id", "revision", "payload", "title", "field_revisions", "trashed", "duplicate_of"]},
  reference_aliases: {key: "id", columns: ["id", "item"]},
  reference_alias_identifiers: {key: "id", columns: ["id", "reference_alias", "kind", "fingerprint", "item_type"]},
  annotations: {key: "id", columns: ["id", "item", "attachment", "page", "revision", "payload", "deleted"]},
  collections: {key: "id", columns: ["id", "name", "parent", "revision", "deleted"]},
  collection_items: {key: "id", columns: ["id", "collection", "item"]},
  changes: {key: "cursor", columns: ["cursor", "request_id", "digest", "result", "actor"]},
  jobs: {key: "id", columns: ["id", "digest", "mode", "index_sha", "state", "created_ms", "lease", "lease_until",
    "attempts", "provider_retries", "input", "output", "error"]},
  research_controls: {key: "id", columns: ["id", "inference", "external_discovery", "daily_limit", "epoch_day", "requests"]},
  webhook_subscriptions: {key: "id", columns: ["id", "enabled", "cursor", "pending_cursor", "attempts", "lease", "lease_until", "retry_at", "last_status"]},
  members: {key: "id", columns: ["id", "name", "role", "digest", "created_ms", "expires_ms", "revoked_ms", "identity"]},
  notes: {key: "id", columns: ["id", "revision", "snapshot"]}
};
const emptyCounts = () => Object.fromEntries([...Object.keys(archiveTables), "blobs"].map(name => [name, 0]));
const sha256 = /^[a-f0-9]{64}$/;

export async function copyBlob(source, destination, digest, publish) {
  if (!sha256.test(digest)) throw new Error("Invalid archived attachment digest");
  const {stream} = await source.open(digest);
  await destination.put(digest, stream, publish);
}

export function referencedBlobs(name, row) {
  if (name === "annotations" && !row.deleted) return [row.attachment];
  if (name !== "items") return [];
  const files = JSON.parse(row.payload).attachments;
  return Array.isArray(files) ? files.map(file => file?.sha256).filter(Boolean) : [];
}

export function resetJobLease(row) {
  const deferred = row.state === "queued" && row.lease === null;
  if (row.state === "running") row.state = "queued";
  row.lease = null;
  if (!deferred) row.lease_until = 0;
}

export async function indexRestoredItem(tx, scope, row, {replace = false} = {}) {
  const data = JSON.parse(row.payload);
  await indexItem(tx, scope, row.id, data, {replace});
  await indexReference(tx, scope, row.id, data, {replace});
  await indexZoteroLinks(tx, scope, row.id, data, {replace});
  const tags = tagRows(scope, row.id, data.tags);
  if (tags.length) await tx("metis_item_tags").insert(tags);
  await updatePdfLinks(tx, scope, row.id, data, replace ? undefined : {});
}

// The service publishes file content before committing references. Files are
// immutable. Enumerating them after the SQL snapshot therefore includes every
// committed file, including uploads whose metadata write is still pending.
export async function backup(connection, scope, storage, directory, {trackingMove} = {}) {
  uuid(scope);
  const db = database(connection);
  let created = false;
  try {
    await mkdir(directory, {mode: 0o700});
    created = true;
    const rows = await open(join(directory, "records.ndjson"), "wx", 0o600);
    const hash = createHash("sha256");
    const counts = emptyCounts();
    async function emit(name, row) {
      const line = JSON.stringify([name, row]) + "\n";
      hash.update(line);
      await rows.writeFile(line);
      counts[name]++;
    }
    const referencedFiles = new Set();
    let cursor, sequence;
    try {
      await db.transaction(async tx => {
        const library = await tx("metis_libraries").where({id: scope}).first("cursor", "tracking_move", "move_sequence");
        if (!library) throw new Error("Source library does not exist");
        if (trackingMove) {
          if (library.tracking_move !== trackingMove) throw new Error("Source move tracking is unavailable");
          sequence = String(library.move_sequence);
        }
        cursor = String(library.cursor);
        for (const [name, {key, columns}] of Object.entries(archiveTables)) {
          let last;
          while (true) {
            const query = tx("metis_" + name).where({library: scope}).orderBy(key).limit(100).select(columns);
            if (last !== undefined) query.where(key, ">", last);
            const batch = await query;
            if (!batch.length) break;
            for (const row of batch) {
              if (name === "changes") row.cursor = String(row.cursor);
              if (name === "collections" || name === "annotations") row.deleted = Boolean(row.deleted);
              if (name === "items") row.trashed = Boolean(row.trashed);
              if (name === "research_controls") row.external_discovery = Boolean(row.external_discovery);
              if (name === "webhook_subscriptions") row.enabled = Boolean(row.enabled);
              for (const digest of referencedBlobs(name, row)) referencedFiles.add(digest);
              await emit(name, row);
            }
            last = batch.at(-1)[key];
          }
        }
      }, {isolationLevel: "repeatable read"});
      const source = libraryBlobs(storage, scope);
      const target = fileBlobs(join(directory, "blobs"), scope);
      for await (const digest of source.list()) {
        await copyBlob(source, target, digest);
        await emit("blobs", digest);
        referencedFiles.delete(digest);
      }
      if (referencedFiles.size) throw new Error("Referenced attachment is missing from storage");
      await rows.sync();
    } finally { await rows.close(); }
    const manifest = {version: 15, scope, cursor, counts, sha256: hash.digest("hex")};
    await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest) + "\n", {flag: "wx", mode: 0o600});
    return trackingMove ? {...manifest, sequence} : manifest;
  } catch (error) {
    if (created) await rm(directory, {recursive: true, force: true});
    throw error;
  } finally { await db.destroy(); }
}

export async function readArchiveManifest(directory, scope) {
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  if (!manifest || !Number.isInteger(manifest.version) || manifest.version < 1 || manifest.version > 15 ||
      (scope !== undefined && manifest.scope !== scope) || typeof manifest.sha256 !== "string" || !sha256.test(manifest.sha256)) {
    throw new Error("Archive version, library ID or checksum is invalid");
  }
  uuid(manifest.scope);
  return manifest;
}

async function assertEmptyLibrary(tx, scope, cursor) {
  if (String(cursor) !== "0") throw new Error("Destination library contains changes");
  for (const name of Object.keys(archiveTables)) {
    if (await tx("metis_" + name).where({library: scope}).first()) throw new Error("Destination library contains records");
  }
}

export async function restore(connection, scope, storage, directory, {moveId, replayFrom = null, adoption} = {}) {
  uuid(scope);
  if (moveId) uuid(moveId);
  if (adoption) {
    uuid(adoption.previous);
    uuid(adoption.id);
    if (moveId) throw new Error("A library move and desktop restore cannot share a transaction");
  }
  const manifest = await readArchiveManifest(directory, scope);
  const archivedCounts = {
    ...(manifest.version < 15 ? {reference_alias_identifiers: 0} : {}),
    ...(manifest.version < 13 ? {reference_aliases: 0} : {}),
    ...(manifest.version < 12 ? {webhook_subscriptions: 0} : {}),
    ...(manifest.version < 11 ? {research_controls: 0} : {}),
    ...(manifest.version < 5 ? {annotations: 0} : {}),
    ...(manifest.version < 4 ? {collections: 0, collection_items: 0} : {}),
    ...(manifest.version < 3 ? {members: 0} : {}),
    ...(manifest.version === 1 ? {jobs: 0} : {}),
    ...manifest.counts
  };
  const db = database(connection);
  try {
    if (!moveId) await db.migrate.latest();
    await db.transaction(async tx => {
      if (adoption && adoption.previous !== scope) {
        const current = await lockWritableLibrary(tx, adoption.previous);
        if (current.tracking_move) throw new ApiError(503, "Library move is in progress");
        await assertEmptyLibrary(tx, adoption.previous, current.cursor);
      }
      const row = moveId ? {id: scope, write_fence: moveId, restore_id: moveId, move_replayed: replayFrom} : {id: scope};
      await tx("metis_libraries").insert(row).onConflict("id").ignore();
      const library = moveId
        ? await tx("metis_libraries").where({id: scope}).forUpdate().first()
        : await lockWritableLibrary(tx, scope);
      if (moveId && (library.restore_id !== moveId || library.write_fence !== moveId)) {
        throw new Error("Destination is reserved by a different library copy");
      }
      if (!moveId && library.tracking_move) throw new ApiError(503, "Library move is in progress");
      await assertEmptyLibrary(tx, scope, library.cursor);
      const source = fileBlobs(join(directory, "blobs"), scope);
      const destination = libraryBlobs(storage, scope);
      const hash = createHash("sha256"), counts = emptyCounts();
      const duplicateLinks = new Map();
      let changeCursor = 0n;
      const input = createReadStream(join(directory, "records.ndjson"));
      input.on("data", chunk => hash.update(chunk));
      const lines = createInterface({input, crlfDelay: Infinity});
      try {
        for await (const line of lines) {
          const [name, value] = JSON.parse(line);
          if (name === "blobs") {
            await copyBlob(source, destination, value, publish => commitAttachment(tx, scope, value, publish));
          } else {
            if (!Object.hasOwn(archiveTables, name)) throw new Error("Unknown archive record");
            if (manifest.version < 3) {
              if (name === "changes") value.actor = null;
              if (name === "items") value.field_revisions = null;
            }
            if (manifest.version < 6 && name === "jobs") value.mode = JSON.parse(value.input).mode;
            if (manifest.version < 7 && name === "jobs") value.index_sha = null;
            if (manifest.version < 8 && name === "items") value.trashed = false;
            if (manifest.version < 9 && name === "items") value.duplicate_of = null;
            if (manifest.version < 10 && name === "members") value.identity = null;
            if (manifest.version < 14 && name === "jobs") value.provider_retries = 0;
            const {columns} = archiveTables[name];
            if (Object.keys(value).length !== columns.length || columns.some(k => !Object.hasOwn(value, k))) {
              throw new Error("Invalid record columns in archive");
            }
            if (name === "changes" && BigInt(value.cursor) !== ++changeCursor) throw new Error("Change cursor gap");
            if (name === "members" && value.identity !== null &&
                (typeof value.identity !== "string" || !sha256.test(value.identity) || !["reader", "editor"].includes(value.role))) {
              throw new Error("Invalid archived institutional member");
            }
            if (name === "items" && typeof value.trashed !== "boolean") throw new Error("Invalid archived trash state");
            if (name === "research_controls" && (manifest.version < 11 || !validArchivedResearchControls(value))) {
              throw new Error("Invalid archived research controls");
            }
            if (name === "webhook_subscriptions" && (manifest.version < 12 || !archivedWebhook(value, manifest.cursor))) {
              throw new Error("Invalid archived research webhook subscription");
            }
            if (name === "items" && value.duplicate_of !== null) {
              if (!value.trashed || !isUuid(value.duplicate_of)) throw new Error("Invalid archived duplicate link");
              duplicateLinks.set(value.id, value.duplicate_of);
            }
            if (name === "reference_aliases" && (manifest.version < 13 || !isUuid(value.id) || !isUuid(value.item) || value.id === value.item)) {
              throw new Error("Invalid archived reference alias");
            }
            if (name === "reference_alias_identifiers" && (manifest.version < 15 || !validArchivedAliasIdentifier(value))) {
              throw new Error("Invalid archived reference alias identifier");
            }
            if (name === "jobs") {
              if (!Number.isInteger(value.provider_retries) || value.provider_retries < 0) {
                throw new Error("Invalid archived research retry count");
              }
              resetJobLease(value);
            }
            await tx("metis_" + name).insert({...value, library: scope});
            if (name === "items") await indexRestoredItem(tx, scope, value);
            if (name === "jobs") await indexExtractedPages(tx, scope, value);
          }
          counts[name]++;
        }
      } finally { lines.close(); input.destroy(); }
      if (hash.digest("hex") !== manifest.sha256 || String(changeCursor) !== manifest.cursor ||
          Object.keys(counts).some(key => counts[key] !== archivedCounts[key])) throw new Error("Archive verification failed");
      if (counts.reference_aliases && await tx(aliasTable + " as aliases").where("aliases.library", scope)
        .join("metis_items as items", join => join.on("items.library", "aliases.library").on("items.id", "aliases.id")).first("aliases.id")) {
        throw new Error("An archived reference alias conflicts with a saved reference");
      }
      const targets = [...new Set(canonicalIds(duplicateLinks).values())];
      if (targets.includes(null)) throw new Error("Duplicate links in archive form a cycle");
      for (let offset = 0; offset < targets.length; offset += 500) {
        const batch = targets.slice(offset, offset + 500);
        const rows = await tx("metis_items").where({library: scope}).whereIn("id", batch).select("id");
        if (rows.length !== batch.length) throw new Error("Duplicate link target is missing from archive");
      }
      await verifyCollectionTree(tx, scope);
      await tx("metis_libraries").where({id: scope}).update({cursor: manifest.cursor, ...(adoption && {restore_id: adoption.id})});
      if (!moveId && counts.notes && tx.client.config.client === "mysql2") await signalMysqlLive(tx, scope, "notes");
    });
    return manifest;
  } finally { await db.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, directory] = process.argv.slice(2);
  if (!["backup", "restore"].includes(command) || !directory) throw new Error("Usage: node service/backup.mjs backup|restore DIRECTORY");
  const {DATABASE_URL, METIS_LIBRARY_ID, METIS_BLOB_ROOT, METIS_TOPOLOGY_FILE} = process.env;
  let result;
  if (METIS_TOPOLOGY_FILE) {
    const {openHosted} = await import("./hosted.mjs");
    const hosted = await openHosted(METIS_TOPOLOGY_FILE);
    try { result = await hosted[command](METIS_LIBRARY_ID, directory); }
    finally { await hosted.close(); }
  } else {
    const operation = command === "backup" ? backup : restore;
    result = await operation(DATABASE_URL, METIS_LIBRARY_ID, METIS_BLOB_ROOT ?? join(homedir(), ".metis", "blobs"), directory);
  }
  console.log(JSON.stringify(result));
}
