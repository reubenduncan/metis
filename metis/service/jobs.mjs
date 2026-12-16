import {randomUUID, createHash} from "node:crypto";
import {databaseEpochMs} from "./database.mjs";
import {ApiError, uuid} from "./errors.mjs";
import {assertEditor} from "./members.mjs";
import {lockWritableLibrary, recordMoveChanges, writableShardLibraries} from "./fence.mjs";
import {activePdfReferences, indexExtractedPages, selectResearchPdfs} from "./pdf-search.mjs";
import {pdfLimits} from "./extract.mjs";
import {tagLabel} from "./tags.mjs";
import {appendReceipt, priorLibraryChange} from "./changes.mjs";
import {metadataProposals} from "./metadata-proposals.mjs";
import {researchControls} from "./research-controls.mjs";
import {extractedJobPages, extractedSourceSummaries, reusablePdfExtraction} from "./research-pages.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {referenceAliases} from "./reference-aliases.mjs";

export const researchModes = Object.freeze(["extract", "find", "parse", "summarise", "analyse", "discover"]);
const leaseMs = 60_000;
const historyPageSize = 25;
const providerRetryDelays = [2000, 8000];
const maximumProviderWaitMs = 86_400_000;
const inputDigest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function researchSourceSearch(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["query", "collection", "tag", "limit"].includes(key)) ||
      typeof value.query !== "string" || !value.query.trim() || value.query.length > 300) {
    throw new ApiError(400, "Expected PDF search terms of up to 300 characters and optional collection, tag and PDF limit");
  }
  const limit = value.limit === undefined ? 4 : value.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8) throw new ApiError(400, "Select between one and eight PDFs");
  return {query: value.query.trim(), ...(value.collection !== undefined && {collection: uuid(value.collection)}),
    ...(value.tag !== undefined && {tag: tagLabel(value.tag)}), limit};
}

function includeMatchedPage(source) {
  if (source.matchedPage <= pdfLimits.maxPages) return source;
  const from = source.matchedPage - Math.floor(pdfLimits.maxPages / 2);
  return {...source, pageRange: {from, to: Math.min(1_000_000, from + pdfLimits.maxPages - 1)}};
}

async function pinnedResearchSource(tx, library, {itemId, sha256}, resolveMovedSources) {
  async function read(id) {
    const row = await tx("metis_items").where({library, id}).first("id", "payload", "revision", "trashed", "duplicate_of");
    if (!row) return;
    const data = JSON.parse(row.payload);
    return {...row, title: data.title, hasAttachment: data.attachments?.some(file => file?.sha256 === sha256)};
  }
  let item = await read(itemId);
  if (resolveMovedSources) {
    if (!item) {
      const alias = (await referenceAliases(tx, library, [itemId])).get(itemId);
      if (alias) item = await read(alias);
    }
    if (item?.duplicate_of && (item.trashed || !item.hasAttachment)) {
      const retained = (await duplicateTargets(tx, library, [[item.id, item.duplicate_of]])).get(item.id);
      const target = retained && await read(retained);
      if (target && !target.trashed) item = target;
    }
    if (item && !item.trashed && !item.hasAttachment) {
      const copies = await activePdfReferences(tx, library, sha256, 2);
      if (copies.length > 1) throw new ApiError(409, "This PDF version is attached to multiple active references. Replace the old pin with the intended reference.");
      if (copies.length) item = await read(copies[0]);
    }
  }
  if (!item) throw new ApiError(404, "Source item not found");
  if (item.trashed) throw new ApiError(409, "Restore this reference from Trash before starting research");
  if (!item.hasAttachment) throw new ApiError(404, "Attachment does not belong to source");
  return {itemId: item.id, revision: item.revision, title: item.title};
}

export function configuredResearchConcurrency(env = process.env, hosted = false) {
  const input = env.METIS_LIBRARY_RESEARCH_CONCURRENCY;
  if (input === undefined || input === "") return hosted ? 1 : null;
  const limit = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("METIS_LIBRARY_RESEARCH_CONCURRENCY must be a positive integer");
  }
  return limit;
}

function activeLeases(db) {
  return db("metis_jobs").whereIn("state", ["running", "cancelled", "queued"]).whereNotNull("lease")
    .where("lease_until", ">", databaseEpochMs(db));
}

function claimable(db, query, {localOnly = false, canDiscover = false} = {}) {
  if (localOnly) query.where({mode: "extract"});
  else if (!canDiscover) query.where(q => q.whereNull("mode").orWhereNot("mode", "discover"));
  return query.whereIn("state", ["queued", "running"]).where("lease_until", "<=", databaseEpochMs(db));
}

export function readyLibraries(db, shard, capabilities, after, maxActive) {
  const ready = claimable(db, db("metis_jobs"), capabilities).select("library")
    .whereColumn("metis_jobs.library", "metis_libraries.id");
  const query = writableShardLibraries(db, shard, after).whereExists(ready);
  if (maxActive != null) {
    const full = activeLeases(db).select("id").whereColumn("metis_jobs.library", "metis_libraries.id").limit(1).offset(maxActive - 1);
    query.whereNotExists(full);
  }
  return query.pluck("id");
}

export async function queuePdfIndex(tx, library, sources) {
  const unique = [...new Map(sources.map(source => [source.sha256, source])).values()];
  const jobs = [];
  for (let offset = 0; offset < unique.length; offset += 250) {
    const batch = unique.slice(offset, offset + 250);
    const existing = new Set((await tx("metis_jobs").where({library})
      .whereIn("index_sha", batch.map(source => source.sha256)).select("index_sha")).map(row => row.index_sha));
    const rows = batch.filter(source => !existing.has(source.sha256)).map(source => {
      const input = {mode: "extract", question: "", sources: [source]};
      return {library, id: randomUUID(), digest: inputDigest(input), mode: "extract", index_sha: source.sha256,
        state: "queued", created_ms: Date.now(), lease: null, lease_until: 0, attempts: 0, input: JSON.stringify(input)};
    });
    if (!rows.length) continue;
    await tx("metis_jobs").insert(rows);
    jobs.push(...rows.map(row => row.id));
  }
  return jobs;
}

export async function refreshPdfIndexOnUpload(tx, library, digest) {
  const row = await tx("metis_jobs").where({library, index_sha: digest}).whereIn("state", ["failed", "running"]).first("id");
  if (!row) return null;
  await tx("metis_jobs").where({library, id: row.id}).update({state: "queued", error: null});
  return row.id;
}

function jobSummary(row) {
  const retryAt = row.state === "queued" && !row.lease ? Number(row.lease_until) : 0;
  return {id: row.id, state: row.state, attempts: row.attempts, createdAt: Number(row.created_ms),
    input: JSON.parse(row.input), error: row.error, ...(retryAt > 0 && {retryAt})};
}

function publicJob(row) {
  const summary = jobSummary(row);
  const result = row.output ? JSON.parse(row.output) : null;
  if (result?.pdfExtraction !== undefined) delete result.pdfExtraction;
  const proposals = metadataProposals(summary.input, result);
  if (proposals.length) result.metadataProposals = proposals;
  else if (result?.metadataProposals !== undefined) delete result.metadataProposals;
  return {...summary, result};
}

export function researchJobs(db, library, maxActive) {
  const rows = () => db("metis_jobs").where({library});
  const controls = researchControls(db, library);
  async function recordState(tx, clock, id, state, actor) {
    const change = {kind: "research-job", id, state};
    const receipt = await appendReceipt(tx, library, clock, randomUUID(), inputDigest(change), actor, change);
    return ["changes", receipt.cursor];
  }
  function updateClaim({id, lease}, changes, {requireActive = changes.state !== "queued"} = {}) {
    return db.transaction(async tx => {
      const clock = await lockWritableLibrary(tx, library);
      const owned = tx("metis_jobs").where({library, id, lease});
      const attempt = owned.clone().where({state: "running"});
      if (requireActive) attempt.where("lease_until", ">", databaseEpochMs(tx));
      const updated = await attempt.update(changes);
      if (!updated) {
        // A worker finishing or releasing a revoked attempt has stopped using its slot.
        // Renewal only detects the revocation. The worker still needs to stop and clean up.
        if (changes.state && await owned.whereIn("state", ["queued", "cancelled"]).update({lease: null, lease_until: 0})) {
          await recordMoveChanges(tx, library, clock, ["jobs", id]);
        }
        return false;
      }
      const records = [["jobs", id]];
      if (changes.state) {
        const row = await tx("metis_jobs").where({library, id}).first("id", "mode", "created_ms", "index_sha");
        let cursor = clock.cursor;
        const indexed = changes.state === "succeeded" && changes.output
          ? await indexExtractedPages(tx, library, {...row, ...changes}) : [];
        if (indexed.length) {
          const change = {kind: "pdf-index", id, attachments: indexed};
          const receipt = await appendReceipt(tx, library, clock, randomUUID(), inputDigest(change), undefined, change);
          cursor = receipt.cursor;
          records.push(["changes", receipt.cursor]);
        }
        if (!row.index_sha) records.push(await recordState(tx, {...clock, cursor}, id, changes.state));
      }
      await recordMoveChanges(tx, library, clock, ...records);
      return Boolean(updated);
    });
  }
  function finish(claim, output, error = null) {
    return updateClaim(claim, {state: error ? "failed" : "succeeded",
      output: output ? JSON.stringify(output) : null, error, lease: null, lease_until: 0});
  }
  async function job(id, {includePageText = true} = {}) {
    const row = await rows().where({id: uuid(id)}).first();
    if (!row) throw new ApiError(404, "Research job not found");
    const output = publicJob(row);
    if (!includePageText && output.input.mode === "extract" && Array.isArray(output.result?.sources)) {
      const {sources, ...result} = output.result;
      output.result = {...result, extractedSources: extractedSourceSummaries(sources)};
    }
    return output;
  }
  async function transition(id, actor, from, changes, {action, requestId, runtime}) {
    uuid(id);
    const command = requestId === undefined ? null : ["research-job-control", action, id];
    return db.transaction(async tx => {
      const clock = await lockWritableLibrary(tx, library);
      await assertEditor(tx, library, actor);
      const prior = command && await priorLibraryChange(tx, library, requestId, command);
      const query = tx("metis_jobs").where({library, id});
      const row = await query.clone().first();
      if (!row) throw new ApiError(404, "Research job not found");
      if (prior) return publicJob(row);

      const changed = from.includes(row.state);
      let current = row;
      const records = [];
      if (changed) {
        if (runtime) await controls.check(tx, row.mode ?? JSON.parse(row.input).mode, runtime);
        // Keep any active lease while a worker stops. Clear deadlines for deferred jobs.
        const next = row.lease ? changes : {...changes, lease_until: 0};
        await query.update(next);
        current = {...row, ...next};
        records.push(["jobs", id]);
      }
      if (command) {
        // A command that made no change still needs a receipt before a later attempt starts.
        const change = changed && !row.index_sha ? {kind: "research-job", id, state: current.state} :
          {kind: "research-job-control", id, action, state: current.state};
        const receipt = await appendReceipt(tx, library, clock, requestId, inputDigest(command), actor, change);
        records.push(["changes", receipt.cursor]);
      } else if (changed && !row.index_sha) records.push(await recordState(tx, clock, id, current.state, actor));
      if (records.length) await recordMoveChanges(tx, library, clock, ...records);
      return publicJob(current);
    });
  }
  return {
    job, controls,
    pages: (id, options) => extractedJobPages(db, library, id, options),
    reusableExtraction: (source, profile) => reusablePdfExtraction(db, library, source, profile),
    async list(after) {
      const query = rows().whereNull("index_sha").orderBy([{column: "created_ms", order: "desc"}, {column: "id", order: "desc"}])
        .limit(historyPageSize + 1);
      if (after != null) {
        const match = /^(\d{1,16}):([a-f0-9-]{36})$/.exec(after);
        const time = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(time)) throw new ApiError(400, "Invalid research history cursor");
        const id = uuid(match[2]);
        query.andWhere(q => q.where("created_ms", "<", time)
          .orWhere(tie => tie.where("created_ms", time).where("id", "<", id)));
      }
      const result = await query.select("id", "state", "attempts", "created_ms", "input", "error", "lease", "lease_until");
      const page = result.slice(0, historyPageSize), last = page.at(-1);
      return {jobs: page.map(jobSummary), next: result.length > historyPageSize ? last.created_ms + ":" + last.id : null};
    },
    async submit(id, body, actor, runtime) {
      uuid(id);
      if (!researchModes.includes(body.mode) || typeof (body.question ?? "") !== "string" || (body.question?.length ?? 0) > 2000) {
        throw new ApiError(400, "Expected a research mode, up to eight sources and an optional question");
      }
      const question = body.question?.trim() ?? "";
      const discovery = body.mode === "discover";
      const sourceSearch = body.sourceSearch === undefined ? undefined : researchSourceSearch(body.sourceSearch);
      const {resolveMovedSources} = body;
      if (resolveMovedSources !== undefined && (typeof resolveMovedSources !== "boolean" || discovery || sourceSearch)) {
        throw new ApiError(400, "Source relocation requires a boolean and explicit PDF sources");
      }
      if (sourceSearch && (body.mode !== "analyse" || !question || body.sources !== undefined)) {
        throw new ApiError(400, "Analysis with PDF search requires a question and no pinned sources");
      }
      const requested = (discovery || sourceSearch) && body.sources === undefined ? [] : body.sources;
      if (!sourceSearch && (!Array.isArray(requested) || (discovery ? requested.length || !question : !requested.length || requested.length > 8))) {
        throw new ApiError(400, discovery ? "Discovery requires a question and no attached sources" : "Expected one to eight PDF sources");
      }
      const sources = requested.map(source => {
        const itemId = uuid(source?.itemId);
        if (typeof source.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(source.sha256)) throw new ApiError(400, "Invalid attachment digest");
        const {pageRange} = source;
        if (pageRange === undefined) return {itemId, sha256: source.sha256};
        if (!Number.isSafeInteger(pageRange?.from) || !Number.isSafeInteger(pageRange?.to) ||
            pageRange.from < 1 || pageRange.to < pageRange.from || pageRange.to > 1_000_000) {
          throw new ApiError(400, "Expected a valid PDF page range");
        }
        return {itemId, sha256: source.sha256, pageRange: {from: pageRange.from, to: pageRange.to}};
      });
      const input = {mode: body.mode, question, sources, ...(sourceSearch && {sourceSearch}),
        ...(resolveMovedSources && {resolveMovedSources})};
      const digest = inputDigest(input);
      let selected = sources;
      if (sourceSearch) {
        await assertEditor(db, library, actor);
        // Resolve candidates before taking the write lock. A retry reads the
        // original job even if its index matches have since changed.
        if (!await rows().where({id}).first("id")) {
          selected = (await selectResearchPdfs(db, library, sourceSearch)).map(includeMatchedPage);
        }
      }
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        await assertEditor(tx, library, actor);
        const prior = await tx("metis_jobs").where({library, id}).first();
        if (prior) {
          if (prior.digest !== digest) throw new ApiError(409, "Idempotency key reused with different research input");
          return publicJob(prior);
        }
        await controls.check(tx, input.mode, runtime);
        if (sourceSearch && !selected.length) throw new ApiError(404, "No indexed PDFs match these search terms and filters");
        input.sources = selected;
        for (const source of selected) {
          Object.assign(source, await pinnedResearchSource(tx, library, source, resolveMovedSources));
        }
        const row = {library, id, digest, mode: input.mode, state: "queued", created_ms: Date.now(), lease: null,
          lease_until: 0, attempts: 0, input: JSON.stringify(input), output: null, error: null};
        await tx("metis_jobs").insert(row);
        const change = await recordState(tx, clock, id, "queued", actor);
        await recordMoveChanges(tx, library, clock, ["jobs", id], change);
        return publicJob(row);
      });
    },
    async cancel(id, actor, requestId) {
      return transition(id, actor, ["queued", "running"], {state: "cancelled"}, {action: "cancel", requestId});
    },
    async retry(id, actor, runtime, requestId) {
      return transition(id, actor, ["failed", "cancelled"], {state: "queued", error: null, provider_retries: 0},
        {action: "retry", requestId, runtime});
    },
    async claim(capabilities, {skipBusy = false} = {}) {
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library, {skipBusy});
        if (!clock) return null;
        const query = claimable(tx, tx("metis_jobs").where({library}), capabilities);
        if (maxActive != null) {
          const full = activeLeases(tx).where({library}).select("id").limit(1).offset(maxActive - 1);
          query.whereNotExists(full);
        }
        const row = await query
          .orderByRaw("CASE WHEN index_sha IS NULL THEN 0 ELSE 1 END")
          .orderBy("created_ms").orderBy("id").forUpdate().skipLocked().first();
        if (!row) return null;
        const lease = randomUUID();
        await tx("metis_jobs").where({library, id: row.id}).update({
          lease, state: "running", lease_until: tx.raw("? + ?", [databaseEpochMs(tx), leaseMs]), attempts: row.attempts + 1
        });
        const records = [["jobs", row.id]];
        if (!row.index_sha) records.push(await recordState(tx, clock, row.id, "running"));
        await recordMoveChanges(tx, library, clock, ...records);
        return {id: row.id, input: JSON.parse(row.input), lease, providerRetries: row.provider_retries};
      });
    },
    renew(claim) {
      return updateClaim(claim, {lease_until: db.raw("? + ?", [databaseEpochMs(db), leaseMs])});
    },
    release(claim) {
      return updateClaim(claim, {state: "queued", lease: null, lease_until: 0});
    },
    finish,
    retryProvider(claim, retryAfterMs, error) {
      const backoff = providerRetryDelays[claim.providerRetries];
      if (backoff === undefined || retryAfterMs > maximumProviderWaitMs) return finish(claim, null, error);
      // A queued job without a lease uses the same eligibility deadline as an active claim.
      // Older workers already check it and will also leave the deferred job alone.
      const deadline = db.raw("? + ?", [databaseEpochMs(db), Math.max(backoff, retryAfterMs)]);
      return updateClaim(claim, {state: "queued", lease: null, lease_until: deadline,
        provider_retries: claim.providerRetries + 1}, {requireActive: true});
    }
  };
}
