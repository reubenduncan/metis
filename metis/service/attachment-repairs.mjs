import {randomUUID} from "node:crypto";
import {databaseEpochMs} from "./database.mjs";
import {ApiError} from "./errors.mjs";
import {lockWritableLibrary, writableShardLibraries} from "./fence.mjs";

const table = "metis_attachment_repairs";
const leaseMs = 30000;
const available = db => db(table).where("retry_at", "<=", databaseEpochMs(db))
  .where("lease_until", "<=", databaseEpochMs(db));

export function enqueueAttachmentRepair(tx, library, digest) {
  const generation = randomUUID();
  // A repair that started before this publication must leave the new intent pending.
  return tx(table).insert({library, digest, generation}).onConflict(["library", "digest"]).merge({generation});
}

export async function commitAttachment(tx, library, digest, publish) {
  const result = await publish();
  if (result?.degraded) await enqueueAttachmentRepair(tx, library, digest);
  return result === true || result?.added === true;
}

export function readyAttachmentLibraries(db, shard, after, scope) {
  const ready = available(db).select("library").whereColumn(table + ".library", "metis_libraries.id");
  const query = writableShardLibraries(db, shard, after, 50).whereExists(ready);
  if (scope) query.where("metis_libraries.id", scope);
  return query.pluck("id");
}

export function attachmentRepairs(db, library) {
  const claimed = (connection, {digest, lease}) => connection(table).where({library, digest, lease});
  return {
    async claim() {
      return db.transaction(async tx => {
        if (!await lockWritableLibrary(tx, library, {skipBusy: true})) return null;
        const row = await available(tx).where({library}).orderBy("retry_at").orderBy("digest").forUpdate().first();
        if (!row) return null;
        const lease = randomUUID(), attempts = Math.min(row.attempts + 1, 10);
        await tx(table).where({library, digest: row.digest}).update({lease, attempts,
          lease_until: tx.raw("? + ?", [databaseEpochMs(tx), leaseMs])});
        return {lease, attempts, generation: row.generation, digest: row.digest};
      });
    },
    async renew(job) {
      return Boolean(await claimed(db, job).where("lease_until", ">", databaseEpochMs(db))
        .update({lease_until: db.raw("? + ?", [databaseEpochMs(db), leaseMs])}));
    },
    async complete(job) {
      return db.transaction(async tx => {
        await lockWritableLibrary(tx, library);
        const row = await claimed(tx, job).where("lease_until", ">", databaseEpochMs(tx)).forUpdate().first("generation");
        if (!row) throw new ApiError(503, "Attachment repair lease has ended");
        if (row.generation === job.generation) await claimed(tx, job).delete();
        else await claimed(tx, job).update({lease: null, lease_until: 0});
      });
    },
    async retry(job, {release = false} = {}) {
      const delay = Math.min(5000 * 2 ** (job.attempts - 1), 300000);
      await claimed(db, job).update({lease: null, lease_until: 0,
        retry_at: release ? 0 : db.raw("? + ?", [databaseEpochMs(db), delay])});
    }
  };
}

export function startAttachmentRepairWorker(queues) {
  if (!queues.length) return null;
  let next = 0, timer, active, attempt, stopped = false;

  async function repair() {
    for (let i = 0; i < queues.length && !stopped; i++) {
      const queue = queues[next++ % queues.length];
      let item;
      try { item = await queue.claim(); }
      catch { continue; }
      if (!item) continue;
      const {job, repairs, blobs} = item;
      const controller = attempt = new AbortController();
      if (stopped) controller.abort();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60000)]);
      const heartbeat = setInterval(async () => {
        try { if (!await repairs.renew(job)) controller.abort(); }
        catch { controller.abort(); }
      }, 5000);
      try {
        signal.throwIfAborted();
        // Copies are immutable. Only the queue checkpoint needs the SQL write fence.
        await blobs.repair(job.digest, undefined, signal);
        signal.throwIfAborted();
        await repairs.complete(job);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) console.error("Attachment repair found a checksum conflict on shard " + queue.id);
        await repairs.retry(job, {release: stopped});
      } finally {
        clearInterval(heartbeat);
        attempt = null;
      }
      return true;
    }
    return false;
  }
  function pump() {
    if (stopped) return;
    active = repair().catch(() => false).then(processed => {
      if (!stopped) {
        timer = setTimeout(pump, processed ? 0 : 2000);
        timer.unref();
      }
    });
  }
  pump();
  return {async close() {
    stopped = true;
    clearTimeout(timer);
    attempt?.abort();
    await active;
  }};
}
