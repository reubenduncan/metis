import {libraryChange} from "./changes.mjs";
import {ApiError} from "./errors.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

const recordId = "policy";
const dayMs = 86_400_000;
const maximum = 1_000_000;
const table = "metis_research_controls";
const journalRecord = ["research_controls", recordId];
const modes = ["configured", "local", "disabled"];
const defaults = Object.freeze({inference: "configured", externalDiscovery: true, dailyRequests: null});
const policyColumns = ({inference, externalDiscovery, dailyRequests}) => ({inference, external_discovery: externalDiscovery, daily_limit: dailyRequests});
const validLimit = value => Number.isInteger(value) && value >= 0 && value <= maximum;

export function configuredDailyRequests(env = process.env) {
  const value = env.METIS_AI_DAILY_REQUESTS;
  if (value === undefined || value === "") return null;
  if (!/^\d+$/.test(value) || !validLimit(Number(value))) throw new Error("METIS_AI_DAILY_REQUESTS must be an integer from 0 to 1000000");
  return Number(value);
}

export function validArchivedResearchControls(row) {
  return row.id === recordId && modes.includes(row.inference) && typeof row.external_discovery === "boolean" &&
    (row.daily_limit === null || validLimit(row.daily_limit)) && Number.isInteger(row.requests) && row.requests >= 0 &&
    (row.epoch_day === null ? row.requests === 0 : Number.isInteger(row.epoch_day) && row.epoch_day >= 0 && row.epoch_day < 100_000_000);
}

export function allowedResearchProvider(provider, policy) {
  const local = provider && ["localhost", "127.0.0.1", "[::1]"].includes(provider.url.hostname);
  return Boolean(provider && (policy.inference === "configured" || (policy.inference === "local" && local)));
}

export function requireExternalDiscovery(policy) {
  if (!policy.externalDiscovery) throw new ApiError(403, "External discovery is disabled by this library's research policy");
}

function checkAdmission(state, mode, {provider, discover}, {budget = true} = {}) {
  if (mode === "extract") return;
  if (mode === "discover") {
    requireExternalDiscovery(state.policy);
    if (!discover) throw new ApiError(503, "External discovery is disabled for this installation");
  }
  if (!provider) throw new ApiError(503, "Configure a research provider for this library");
  if (!allowedResearchProvider(provider, state.policy)) throw new ApiError(403, "The library's research policy restricts this inference provider");
  if (budget && state.usage.remaining === 0) {
    const resetsIn = Math.max(1, Math.ceil((state.usage.resetsAt - state.now) / 1000));
    throw new ApiError(429, "The library's daily inference request limit has been reached", {retryAfter: resetsIn, ...state.usage});
  }
}

export function researchControls(db, library) {
  const rows = tx => tx(table).where({library, id: recordId});

  async function state(tx, dailyRequests) {
    const clock = tx.client.config.client === "pg" ? "extract(epoch from clock_timestamp()) * 1000" : "unix_timestamp(current_timestamp(3)) * 1000";
    const row = await tx("metis_libraries as libraries").leftJoin(table + " as controls", "controls.library", "libraries.id")
      .where("libraries.id", library).first("controls.*", tx.raw(clock + " as now_ms"));
    if (!row) throw new ApiError(503, "Library research controls are temporarily unavailable");
    const now = Math.floor(Number(row.now_ms));
    const day = Math.max(Math.floor(now / dayMs), row.epoch_day ?? 0);
    const policy = row.id ? {inference: row.inference, externalDiscovery: Boolean(row.external_discovery), dailyRequests: row.daily_limit} : defaults;
    const cap = Math.min(dailyRequests ?? Infinity, policy.dailyRequests ?? Infinity);
    const attempts = row.epoch_day === day ? row.requests : 0;
    const usage = {attempts, limit: Number.isFinite(cap) ? cap : null, remaining: Number.isFinite(cap) ? Math.max(0, cap - attempts) : null,
      resetsAt: (day + 1) * dayMs};
    return {policy, usage, day, now, exists: Boolean(row.id)};
  }

  async function withClaim(claim, tx, now) {
    if (!await tx("metis_jobs").where({library, id: claim.id, lease: claim.lease, state: "running"})
      .where("lease_until", ">", now).first("id")) throw new ApiError(409, "Research job lease is no longer active");
  }

  return {
    async read(dailyRequests = null) {
      const {policy, usage} = await state(db, dailyRequests);
      return {policy, usage};
    },
    set(key, policy, actor) {
      if (actor && actor.role !== "owner") throw new ApiError(403, "Research policy management requires the installation owner");
      const {inference, externalDiscovery, dailyRequests} = policy;
      if (!modes.includes(inference) || typeof externalDiscovery !== "boolean" || (dailyRequests !== null && !validLimit(dailyRequests))) {
        throw new ApiError(400, "Expected inference, externalDiscovery and a dailyRequests limit or null");
      }
      const normalized = {inference, externalDiscovery, dailyRequests};
      const change = {kind: "research-policy", policy: normalized};
      return libraryChange(db, library, key, change, actor, async tx => {
        const columns = policyColumns(normalized);
        await tx(table).insert({library, id: recordId, ...columns}).onConflict(["library", "id"]).merge(columns);
        return change;
      }, {journal: () => journalRecord});
    },
    async check(tx, mode, runtime) {
      if (runtime && mode !== "extract") checkAdmission(await state(tx, runtime.dailyRequests), mode, runtime);
    },
    reserve(claim, runtime, {optionalProvider} = {}) {
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        const current = await state(tx, runtime.dailyRequests);
        await withClaim(claim, tx, current.now);
        checkAdmission(current, claim.input.mode, runtime, {budget: !optionalProvider});
        const remaining = current.usage.remaining ?? Infinity;
        if (optionalProvider && (remaining < 2 || !allowedResearchProvider(optionalProvider, current.policy))) return false;
        const usage = {epoch_day: current.day, requests: current.usage.attempts + 1};
        if (current.exists) await rows(tx).update(usage);
        else await tx(table).insert({library, id: recordId, ...policyColumns(defaults), ...usage});
        // Reservations survive failures and protect against double spending after a move.
        await recordMoveChanges(tx, library, clock, journalRecord);
        return true;
      });
    },
    checkCatalog(claim, runtime) {
      return db.transaction(async tx => {
        await lockWritableLibrary(tx, library);
        const current = await state(tx, runtime.dailyRequests);
        await withClaim(claim, tx, current.now);
        checkAdmission(current, "discover", runtime, {budget: false});
      });
    }
  };
}
