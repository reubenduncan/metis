import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {database, databasePoolStats, databaseReadiness} from "./database.mjs";
import {ApiError, uuid} from "./errors.mjs";
import {libraryStore} from "./library.mjs";
import {libraryContext} from "./context.mjs";
import {memberAuthenticator, tokenDigest} from "./members.mjs";
import {moveLibrary, placements} from "./moves.mjs";
import {objectStorage, objectStorageConfig} from "./object-storage.mjs";
import {backup, restore} from "./backup.mjs";
import {configuredResearchConcurrency, readyLibraries, researchJobs} from "./jobs.mjs";
import {libraryBlobs} from "./blobs.mjs";
import {databaseNotifications} from "./notifications.mjs";
import {readyWebhookLibraries, researchWebhooks, webhookQueue} from "./webhooks.mjs";
import {attachmentRepairs, readyAttachmentLibraries} from "./attachment-repairs.mjs";
import {workerPlacements} from "./fence.mjs";
import {arxivRequestGate} from "./arxiv-requests.mjs";
import {crossrefRequestGate} from "./crossref-requests.mjs";

const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const locationId = /^[a-z][a-z0-9-]{0,79}$/;
const tokenFormat = /^[0-9a-f]{64}$/;
const placementColumns = ["id", "shard", "state", "move_target"];

function environment(env, key) {
  if (typeof key !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(key) || !Object.hasOwn(env, key) || !env[key]) {
    throw new Error("Configure the database environment variable named by the topology");
  }
  return env[key];
}

function validate({directoryEnv, shards}, env) {
  if (!Array.isArray(shards) || !shards.length) throw new Error("Configure at least one shard");
  const seen = new Set();
  const validated = shards.map(definition => {
    const {id, region, databaseEnv, blobRoot, objectStorage: objectConfig, maxConnections = 10} = definition;
    if (typeof id !== "string" || !locationId.test(id) || typeof region !== "string" || !locationId.test(region) ||
        seen.has(id) ||
        !Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 200) {
      throw new Error("Invalid shard name, region or pool size");
    }
    const fileStorage = typeof blobRoot === "string" && isAbsolute(blobRoot) && objectConfig === undefined;
    const remoteStorage = blobRoot === undefined && objectConfig !== undefined;
    if (!fileStorage && !remoteStorage) {
      throw new Error("Configure one absolute blobRoot or objectStorage for each shard");
    }
    if (fileStorage && env.METIS_REQUIRE_OBJECT_STORAGE === "1") {
      throw new Error("Configure shared objectStorage for regional shard " + id);
    }
    const storageConfig = objectConfig === undefined ? blobRoot : objectStorageConfig(objectConfig, env);
    seen.add(id);
    return {id, region, url: environment(env, databaseEnv), storageConfig, maxConnections};
  });
  return {directory: environment(env, directoryEnv), shards: validated};
}

export async function openHosted(topologyFile, env = process.env) {
  const {directory, shards: config} = validate(JSON.parse(await readFile(topologyFile, "utf8")), env);
  const researchConcurrency = configuredResearchConcurrency(env, true);
  const control = database(directory, {directory: "./directory-migrations/", tableName: "metis_placement_migrations",
    acquireConnectionTimeout: 5000});
  const directoryReadiness = databaseReadiness(control, placements);
  const shards = new Map();
  const placementReads = new Map();
  let closing;
  function close() {
    closing ??= Promise.all([control.destroy(), ...[...shards.values()].map(async shard => {
      await shard.signals?.close();
      shard.storage.close?.();
      await shard.db.destroy();
    })]);
    return closing;
  }
  try {
    for (const shard of config) {
      const db = database(shard.url, {maxConnections: shard.maxConnections, acquireConnectionTimeout: 5000});
      const storage = typeof shard.storageConfig === "string" ? shard.storageConfig : objectStorage(shard.storageConfig);
      shards.set(shard.id, {...shard, db, storage, signals: databaseNotifications(db, shard.url, env),
        authenticateMember: memberAuthenticator(db),
        readiness: databaseReadiness(db, "metis_libraries")});
    }
  } catch (error) {
    await close();
    throw error;
  }

  async function requireSchema(readiness) {
    if (!await readiness.schema()) throw new ApiError(503, "The hosted database schema is not ready", {retryAfter: 1});
  }

  async function resolveLibrary(id) {
    if (typeof id !== "string" || !validId.test(id)) return null;
    await requireSchema(directoryReadiness);
    let pending = placementReads.get(id);
    if (!pending) {
      // A burst for one library shares a directory read. Later requests still
      // see a move as soon as its placement changes.
      pending = control(placements).where({id}).first("shard", "owner_digest", "state")
        .finally(() => placementReads.delete(id));
      placementReads.set(id, pending);
    }
    const placement = await pending;
    if (!placement || placement.state === "provisioning") return null;
    if (!["active", "copying"].includes(placement.state)) throw new ApiError(503, "Library placement is temporarily unavailable");
    const shard = shards.get(placement.shard);
    if (!shard) throw new ApiError(503, "Library placement is unavailable");
    await requireSchema(shard.readiness);
    const library = libraryStore(shard.db, id, {signals: shard.signals, researchConcurrency, authenticateMember: shard.authenticateMember});
    return {...libraryContext(library, id, placement.owner_digest, shard.storage), shard: shard.id};
  }

  async function migrate() {
    await control.migrate.latest();
    // Allow more than one shard on the same DB for small installations. Apply
    // migrations in sequence so such shards never contend for the SQL lock.
    const migrated = new Set();
    for (const shard of shards.values()) {
      if (migrated.has(shard.url)) continue;
      await shard.db.migrate.latest();
      migrated.add(shard.url);
    }
    // Older installations have a directory placement but no local worker index entry.
    for (const {id: shard, db} of shards.values()) {
      let after;
      for (;;) {
        const page = control(placements).where({shard}).whereIn("state", ["active", "copying"]).orderBy("id").limit(250);
        if (after !== undefined) page.where("id", ">", after);
        const ids = await page.pluck("id");
        if (!ids.length) break;
        await db.transaction(async tx => {
          const local = await tx("metis_libraries").whereIn("id", ids).whereNull("write_fence")
            .whereNotExists(tx(workerPlacements).select("library").whereColumn(workerPlacements + ".library", "metis_libraries.id"))
            .orderBy("id").forUpdate().pluck("id");
          if (local.length) await tx(workerPlacements).insert(local.map(library => ({library, shard}))).onConflict("library").ignore();
        });
        after = ids.at(-1);
      }
    }
  }

  async function provision(id, target, token) {
    uuid(id);
    if (typeof token !== "string" || !tokenFormat.test(token)) {
      throw new ApiError(400, "Set a separate 64-character hexadecimal owner token for the library");
    }
    const shard = shards.get(target);
    if (!shard) throw new ApiError(400, "Unknown destination shard");
    await Promise.all([requireSchema(directoryReadiness), requireSchema(shard.readiness)]);
    const owner_digest = tokenDigest(token);
    // Commit the insert before reading the reservation. On MySQL, concurrent
    // inserts that hit a duplicate can otherwise deadlock upgrading their locks.
    await control(placements).insert({id, shard: target, owner_digest, state: "provisioning", provision_id: randomUUID()})
      .onConflict().ignore();
    const entry = await control(placements).where({id}).first();
    if (!entry || entry.shard !== target || entry.owner_digest !== owner_digest) {
      throw new ApiError(409, "Library ID or owner credential is already bound to a different placement");
    }
    if (!["active", "provisioning"].includes(entry.state)) throw new ApiError(409, "Library move is in progress");
    if (entry.state === "provisioning") {
      // A failed shard write leaves an invisible reservation. Repeating the
      // same command can finish it without creating or changing another tenant.
      const reservation = {id, shard: target, owner_digest, state: "provisioning", provision_id: entry.provision_id};
      const reserved = await shard.db.transaction(async db => {
        await db("metis_libraries").insert({id, provision_id: entry.provision_id}).onConflict("id").ignore();
        const row = await db("metis_libraries").where({id}).first("provision_id", "cursor", "write_fence", "restore_id");
        // A legacy reservation may have created an empty library before the shard stored reservation IDs.
        if (!row || row.provision_id !== entry.provision_id ||
            (!entry.provision_id && (String(row.cursor) !== "0" || row.write_fence || row.restore_id))) return false;
        await db(workerPlacements).insert({library: id, shard: target}).onConflict("library").merge({shard: target});
        return true;
      });
      if (!reserved) {
        await control(placements).where(reservation).delete();
        throw new ApiError(409, "The destination already contains a library with this ID");
      }
      await control(placements).where(reservation).update({state: "active", provision_id: null});
    }
    return {id, shard: target, region: shard.region};
  }

  function describePlacement({id, shard, state, move_target}) {
    return {id, shard, region: shards.get(shard)?.region ?? null, state, moveTarget: move_target};
  }

  async function getPlacement(id) {
    const entry = await control(placements).where({id: uuid(id)}).first(placementColumns);
    return entry ? describePlacement(entry) : null;
  }

  async function listPlacements({after, shard, limit = 100} = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new ApiError(400, "Use a page size from 1 to 200");
    const query = control(placements).select(placementColumns).orderBy("id").limit(limit + 1);
    if (after !== undefined) query.where("id", ">", uuid(after));
    if (shard !== undefined) {
      if (typeof shard !== "string" || !locationId.test(shard)) throw new ApiError(400, "Expected a shard name");
      query.where({shard});
    }
    const rows = await query;
    return {placements: rows.slice(0, limit).map(describePlacement), next: rows.length > limit ? rows[limit - 1].id : null};
  }

  function listShards() {
    return [...shards.values()].map(({id, region}) => ({id, region})).sort((a, b) => a.id.localeCompare(b.id));
  }

  async function archive(id, directory, operation) {
    uuid(id);
    const run = async placement => {
      const readable = operation === backup && placement?.state === "copying";
      if (placement?.state !== "active" && !readable) throw new Error("Archive operations require a routable library placement");
      const shard = shards.get(placement.shard);
      if (!shard) throw new Error("Unknown archive storage shard");
      return operation(shard.url, id, shard.storage, directory);
    };
    if (operation === backup) return run(await control(placements).where({id}).first());
    return control.transaction(async tx => run(await tx(placements).where({id}).forUpdate().first()));
  }

  async function reconcileAttachments(id) {
    uuid(id);
    const context = await resolveLibrary(id);
    if (!context?.blobs.reconcile) throw new Error("Mirror reconciliation requires a hosted object store");
    return context.blobs.reconcile((digest, publish) => context.library.publishBlob(undefined, publish, digest));
  }

  function libraryQueues(ids, candidatesFor, claimFor) {
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !shards.has(id))) {
      throw new Error("Choose distinct configured shards for the research worker");
    }
    return ids.map(id => {
      const shard = shards.get(id);
      let after;
      return {id, async claim(capabilities) {
        const schemas = await Promise.all([directoryReadiness.schema(), shard.readiness.schema()]);
        if (!schemas.every(Boolean)) return null;
        const start = after;
        let wrapped = false;
        // The directory can advance while a move activates its local worker index entry.
        for (let page = 0; page < 8; page++) {
          const candidates = await candidatesFor(shard, capabilities, after);
          if (!candidates.length) {
            after = undefined;
            if (!start || wrapped) return null;
            wrapped = true;
            continue;
          }
          const current = await control(placements).where({shard: id}).whereIn("id", candidates)
            .whereIn("state", ["active", "copying"]).pluck("id");
          const eligible = new Set(current);
          for (const library of candidates) {
            if (wrapped && library > start) return null;
            after = library;
            if (!eligible.has(library)) continue;
            const claimed = await claimFor(shard, library, capabilities);
            if (claimed) return claimed;
          }
        }
        return null;
      }};
    });
  }

  function researchQueues(ids = [...shards.keys()]) {
    return libraryQueues(ids, (shard, capabilities, after) => readyLibraries(shard.db, shard.id, capabilities, after, researchConcurrency),
      async (shard, library, capabilities) => {
        const jobs = researchJobs(shard.db, library, researchConcurrency);
        const claim = await jobs.claim(capabilities, {skipBusy: true});
        return claim && {claim, jobs, blobs: libraryBlobs(shard.storage, library)};
      });
  }

  function webhookQueues(targets, ids = [...shards.keys()]) {
    const names = [...targets.keys()];
    if (!names.length) return [];
    return libraryQueues(ids, (shard, _, after) => readyWebhookLibraries(shard.db, shard.id, names, after),
      (shard, library) => webhookQueue(researchWebhooks(shard.db, library), library, targets).claim());
  }

  function attachmentQueues(ids = [...shards.keys()], scope) {
    const mirrored = ids.filter(id => shards.get(id)?.storageConfig.replicas?.length);
    if (!mirrored.length) return [];
    return libraryQueues(mirrored, (shard, _, after) => readyAttachmentLibraries(shard.db, shard.id, after, scope),
      async (shard, library) => {
        const repairs = attachmentRepairs(shard.db, library);
        const job = await repairs.claim();
        return job && {job, repairs, blobs: libraryBlobs(shard.storage, library)};
      });
  }

  async function readyShard(id) {
    const shard = shards.get(id);
    if (!shard) throw new ApiError(404, "Unknown shard");
    const checks = await Promise.all([directoryReadiness.writer(), shard.readiness.writer()]);
    return checks.every(Boolean);
  }

  return {resolveLibrary, researchQueues, webhookQueues, attachmentQueues, close, migrate, provision, getPlacement, listPlacements, listShards,
    reconcileAttachments, readyShard, arxivRequestSlot: arxivRequestGate(control, "metis_hosted_arxiv_requests"),
    crossrefRequestSlot: crossrefRequestGate(control, "metis_hosted_crossref_requests"),
    poolStats: () => [databasePoolStats(control, "directory"), ...[...shards.values()].map(shard => databasePoolStats(shard.db, "shard:" + shard.id))],
    backup: (id, directory) => archive(id, directory, backup),
    restore: (id, directory) => archive(id, directory, restore),
    move: (id, target) => moveLibrary(control, shards, id, target),
    prepareMove: (id, target) => moveLibrary(control, shards, id, target, {prepareOnly: true}),
    ready: () => directoryReadiness.schema({recheck: true})};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const topology = process.env.METIS_TOPOLOGY_FILE;
  const [command, id, shard] = process.argv.slice(2);
  if (!topology || !["migrate", "provision", "prepare-move", "move", "reconcile-attachments"].includes(command)) {
    throw new Error("Set METIS_TOPOLOGY_FILE and run hosted.mjs migrate, provision, prepare-move, move or reconcile-attachments");
  }
  const hosted = await openHosted(topology);
  try {
    if (command === "migrate") await hosted.migrate();
    else if (command === "move") console.log(JSON.stringify(await hosted.move(id, shard)));
    else if (command === "prepare-move") console.log(JSON.stringify(await hosted.prepareMove(id, shard)));
    else if (command === "reconcile-attachments") console.log(JSON.stringify(await hosted.reconcileAttachments(id)));
    else console.log(JSON.stringify(await hosted.provision(id, shard, process.env.METIS_TOKEN)));
  } catch (error) {
    // DB exceptions can include SQL and parameters. Keep credentials and
    // digests out of the command output.
    console.error(error.code ? "Database operation failed (" + error.code + ")" : error.message);
    process.exitCode = 1;
  } finally { await hosted.close(); }
}
