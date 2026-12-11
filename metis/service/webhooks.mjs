import {createHash, createHmac, randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {libraryChange} from "./changes.mjs";
import {ApiError, isUuid} from "./errors.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

const table = "metis_webhook_subscriptions";
const validTarget = /^[a-z][a-z0-9_-]{0,63}$/;
const secretName = /^[A-Z][A-Z0-9_]*$/;
const states = new Set(["succeeded", "failed", "cancelled"]);
const retryDelays = [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000];
const maxAttempts = retryDelays.length + 1;
const leaseMs = 15_000;
const reset = {pending_cursor: null, attempts: 0, lease: null, lease_until: 0, retry_at: 0, last_status: null};

export function webhookTargets(env = process.env) {
  const targets = new Map();
  const inline = env.METIS_RESEARCH_WEBHOOKS, file = env.METIS_RESEARCH_WEBHOOKS_FILE;
  if (!inline && !file) return targets;
  if (inline && file) throw new Error("Configure one research webhook settings source");
  let entries;
  try { entries = JSON.parse(file ? readFileSync(file, "utf8") : inline); }
  catch { throw new Error("Cannot read the research webhook settings"); }
  if (!Array.isArray(entries)) throw new Error("Expected a list of research webhook destinations");
  for (const entry of entries) {
    const {id, library, url, secretEnv} = entry ?? {};
    const endpoint = typeof url === "string" ? URL.parse(url) : null;
    const loopback = endpoint && ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
    const encoded = typeof secretEnv === "string" && secretName.test(secretEnv) ? env[secretEnv] : undefined;
    const sharedKey = typeof encoded === "string" && /^whsec_[A-Za-z0-9+/]{43}=$/.test(encoded) ? Buffer.from(encoded.slice(6), "base64") : null;
    if (typeof id !== "string" || !validTarget.test(id) || targets.has(id) || !isUuid(library) ||
        !endpoint || !(endpoint.protocol === "https:" || (loopback && endpoint.protocol === "http:")) ||
        endpoint.username || endpoint.password || endpoint.hash || endpoint.search || sharedKey?.length !== 32) {
      throw new Error("Invalid research webhook destination, library, URL or signing secret");
    }
    targets.set(id, {library, endpoint, sharedKey});
  }
  return targets;
}

const scopedIds = (targets, library) => [...targets].filter(([, target]) => target.library === library).map(([id]) => id);

export function archivedWebhook(row, head) {
  const validCursor = value => /^\d{1,19}$/.test(value) && BigInt(value) <= BigInt(head);
  return typeof row.id === "string" && validTarget.test(row.id) && typeof row.enabled === "boolean" && validCursor(row.cursor) &&
    (row.pending_cursor === null || (validCursor(row.pending_cursor) && BigInt(row.pending_cursor) > BigInt(row.cursor))) &&
    Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts <= maxAttempts &&
    (row.pending_cursor === null ? row.attempts === 0 : row.enabled) &&
    (row.lease === null || (isUuid(row.lease) && row.pending_cursor !== null)) &&
    [row.lease_until, row.retry_at].every(value => /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value))) &&
    (row.last_status === null || (Number.isInteger(row.last_status) && row.last_status >= 0 && row.last_status <= 599));
}

function due(query, now, idColumn = "id", ids) {
  return query.whereIn(idColumn, ids).where({enabled: true}).where("attempts", "<", maxAttempts)
    .where("lease_until", "<=", now).where("retry_at", "<=", now);
}

export function readyWebhookLibraries(db, ids, after) {
  const query = due(db(table), Date.now(), "id", ids).whereExists(db("metis_libraries").select("id")
    .whereColumn("metis_libraries.id", table + ".library").whereNull("write_fence")
    .whereColumn("metis_libraries.cursor", ">", table + ".cursor"))
    .distinct().orderBy("library").limit(16);
  if (after) query.where("library", ">", after);
  return query.pluck("library");
}

function summaries(rows, targets, library) {
  const saved = new Map(rows.map(row => [row.id, row]));
  return [...new Set([...scopedIds(targets, library), ...saved.keys()])].sort().map(id => {
    const row = saved.get(id);
    const leaseUntil = Number(row?.lease_until);
    return {id, available: targets.get(id)?.library === library, enabled: Boolean(row?.enabled),
      cursor: String(row?.cursor ?? 0), pendingCursor: row?.pending_cursor != null ? String(row.pending_cursor) : null,
      attempts: row?.attempts ?? 0, paused: (row?.attempts ?? 0) >= maxAttempts && leaseUntil <= Date.now(),
      retryAt: Number(row?.retry_at) || leaseUntil || null, lastStatus: row?.last_status ?? null};
  });
}

export function researchWebhooks(db, library) {
  const subscriptions = tx => tx(table).where({library});
  const journal = id => [table.slice("metis_".length), id];
  const requireOwner = actor => {
    if (actor?.role !== "owner") throw new ApiError(403, "Managing webhooks requires the library owner");
  };
  function configure(id, requestId, actor, targets, enabled, retry) {
    requireOwner(actor);
    if (!validTarget.test(id)) throw new ApiError(400, "Invalid research webhook destination ID");
    const change = retry ? {kind: "webhook-retried", target: id} : {kind: "webhook-configured", target: id, enabled};
    return libraryChange(db, library, requestId, change, actor, async tx => {
      const current = await subscriptions(tx).where({id}).first();
      if ((!current || enabled || retry) && targets.get(id)?.library !== library) {
        throw new ApiError(404, "Unknown research webhook destination");
      }
      if (retry) {
        if (!current?.enabled || current.pending_cursor == null) throw new ApiError(409, "No research webhook delivery is waiting");
        if (Number(current.lease_until) > Date.now()) throw new ApiError(409, "Research webhook delivery is in flight");
        await subscriptions(tx).where({id}).update({attempts: 0, retry_at: 0, lease: null, lease_until: 0});
      } else if (!current || Boolean(current.enabled) !== enabled) {
        const {cursor} = await tx("metis_libraries").where({id: library}).first("cursor");
        const value = {enabled, cursor, ...reset};
        if (current) await subscriptions(tx).where({id}).update(value);
        else await tx(table).insert({library, id, ...value});
      }
      return change;
    }, {journal: () => journal(id)});
  }
  return {
    async list(actor, targets) {
      requireOwner(actor);
      return {webhooks: summaries(await subscriptions(db), targets, library)};
    },
    configure(id, requestId, actor, targets, body) {
      if (typeof body.enabled !== "boolean" || Object.keys(body).length !== 1) throw new ApiError(400, "Expected an enabled boolean");
      return configure(id, requestId, actor, targets, body.enabled, false);
    },
    retry(id, requestId, actor, targets) { return configure(id, requestId, actor, targets, undefined, true); },
    async claim(ids) {
      if (!ids.length) return null;
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library, {skipBusy: true});
        if (!clock) return null;
        const now = Date.now();
        const row = await due(subscriptions(tx), now, "id", ids).where("cursor", "<", String(clock.cursor))
          .orderBy(["retry_at", "cursor", "id"]).first();
        if (!row) return null;
        const receipts = await tx("metis_changes").where({library}).where("cursor", ">", String(row.cursor))
          .orderBy("cursor").limit(100).select("cursor", "result");
        const selected = receipts.find(({result}) => {
          const change = JSON.parse(result);
          return change.kind === "research-job" && states.has(change.state);
        });
        let delivery;
        if (selected) {
          const cursor = String(selected.cursor), {id: jobId, state} = JSON.parse(selected.result);
          const lease = randomUUID();
          await subscriptions(tx).where({id: row.id}).update({pending_cursor: cursor, attempts: row.attempts + 1,
            retry_at: 0, lease, lease_until: now + leaseMs});
          const id = "wh_" + createHash("sha256").update(`${library}/${row.id}/${cursor}`).digest("hex");
          delivery = {id, target: row.id, cursor, lease, body: {type: "research.job.completed", version: 1, data: {libraryId: library, jobId, state, cursor}}};
        } else {
          if (!receipts.length) return null;
          await subscriptions(tx).where({id: row.id}).update({cursor: String(receipts.at(-1).cursor)});
        }
        await recordMoveChanges(tx, library, clock, journal(row.id));
        return delivery ?? {advanced: true};
      });
    },
    async finish(delivery, outcome) {
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        const active = subscriptions(tx).where({id: delivery.target, enabled: true, lease: delivery.lease, pending_cursor: delivery.cursor});
        const row = await active.clone().first("attempts");
        if (!row) return false;
        const status = outcome.status;
        const delay = retryDelays[row.attempts - 1] ?? 0;
        await active.update(outcome.ok ? {...reset, cursor: delivery.cursor, last_status: status}
          : {lease: null, lease_until: 0, retry_at: delay ? Date.now() + Math.max(delay, outcome.retryAfter ?? 0) : 0, last_status: status});
        await recordMoveChanges(tx, library, clock, journal(delivery.target));
        return true;
      });
    }
  };
}

export function webhookQueue(store, library, targets) {
  const ids = scopedIds(targets, library);
  return {async claim() {
    const delivery = await store.claim(ids);
    return delivery && (delivery.advanced ? delivery : {delivery, store});
  }};
}

async function send(delivery, destination, signal) {
  const body = JSON.stringify(delivery.body), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", destination.sharedKey).update(`${delivery.id}.${timestamp}.${body}`).digest("base64");
  try {
    const response = await fetch(destination.endpoint, {method: "POST", redirect: "manual", body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), headers: {"content-type": "application/json",
        "webhook-id": delivery.id, "webhook-timestamp": timestamp, "webhook-signature": "v1," + signature}});
    const header = response.headers.get("retry-after");
    const retryAfter = header && (/^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now());
    await response.body?.cancel().catch(() => {});
    return {ok: response.ok, status: response.status, retryAfter: Number.isFinite(retryAfter) ? Math.min(86_400_000, retryAfter) : 0};
  } catch {
    return {ok: false, status: 0};
  }
}

export function startWebhookWorker(queues, targets) {
  if (!targets.size || !queues.length) return null;
  const controller = new AbortController();
  let timer, active, next = 0;
  async function deliver() {
    const offset = next++ % queues.length;
    for (let i = 0; i < queues.length && !controller.signal.aborted; i++) {
      const item = await queues[(offset + i) % queues.length].claim().catch(() => null);
      if (!item) continue;
      if (!item.advanced && !controller.signal.aborted) {
        const dest = targets.get(item.delivery.target);
        if (dest?.library === item.delivery.body.data.libraryId) {
          const outcome = await send(item.delivery, dest, controller.signal);
          if (!controller.signal.aborted) await item.store.finish(item.delivery, outcome);
        }
      }
      return true;
    }
    return false;
  }
  function pump() {
    if (active || controller.signal.aborted) return;
    clearTimeout(timer);
    active = deliver().catch(() => false).then(progress => {
      active = null;
      if (!controller.signal.aborted) { timer = setTimeout(pump, progress ? 0 : 1000); timer.unref(); }
    });
  }
  pump();
  return {wake: pump, async close() { controller.abort(); clearTimeout(timer); await active; }};
}
