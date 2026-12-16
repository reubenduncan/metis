import {homedir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {openLibrary} from "./library.mjs";
import {fileBlobs} from "./blobs.mjs";
import {ResearchProviderUnavailable, researchProvider, runDiscovery, runResearch} from "./research.mjs";
import {configuredDailyRequests} from "./research-controls.mjs";
import {discoveryCatalog} from "./discovery.mjs";
import {ocrSettings} from "./extract.mjs";
import {ApiError, uuid} from "./errors.mjs";
import {startWebhookWorker, webhookQueue, webhookTargets} from "./webhooks.mjs";
import {startAttachmentRepairWorker} from "./attachment-repairs.mjs";

export function startWorker(jobs, blobs, provider, ocr, discover) {
  return pollWorker(() => ({jobs, blobs}), provider, ocr, discover);
}

export function pollWorker(resolve, provider, ocr = ocrSettings(), discover = discoveryCatalog()) {
  return pollClaims(async capabilities => {
    const context = await resolve();
    if (!context) return null;
    const claim = await context.jobs.claim(capabilities);
    return claim && {...context, claim};
  }, provider, ocr, discover);
}

export function startHostedWorker(queues, {concurrency = 2, provider, ocr = ocrSettings(), discover = discoveryCatalog(),
  dailyRequests = configuredDailyRequests()} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("METIS_WORKER_CONCURRENCY must be an integer from 1 to 16");
  }
  const entries = queues.map(queue => ({queue, probe: null, retryAt: 0}));
  let next = 0, closing = false;
  async function claimNext(capabilities) {
    const start = next;
    next = (next + 1) % entries.length;
    for (let offset = 0; offset < entries.length && !closing; offset++) {
      const entry = entries[(start + offset) % entries.length];
      if (entry.probe || Date.now() < entry.retryAt) continue;
      entry.probe = Promise.resolve().then(() => entry.queue.claim(capabilities));
      try {
        const job = await entry.probe;
        if (job) return job;
        entry.retryAt = Date.now() + 1000;
      } catch {
        entry.retryAt = Date.now() + 5000;
        console.error("Research worker could not check shard " + entry.queue.id);
      } finally { entry.probe = null; }
    }
    return null;
  }
  const workers = Array.from({length: concurrency}, () => pollClaims(claimNext, provider, ocr, discover, dailyRequests));
  return {async close() {
    closing = true;
    // Drain admissions before releasing active leases so a stopping peer cannot reclaim them.
    await Promise.allSettled(entries.map(entry => entry.probe));
    await Promise.all(workers.map(worker => worker.close()));
  }};
}

function pollClaims(claimNext, configuredProvider, ocr, discover, dailyRequests = configuredDailyRequests()) {
  const readProvider = typeof configuredProvider === "function" ? configuredProvider : () => configuredProvider;
  let timer, active, controller, stopped = false;
  async function work() {
    const provider = readProvider();
    const runtime = {provider, discover, dailyRequests};
    const job = await claimNext({localOnly: !provider, canDiscover: Boolean(discover)});
    if (!job) return false;
    const {jobs, blobs, claim} = job;
    const attempt = new AbortController();
    controller = attempt;
    if (stopped) attempt.abort();
    const renew = setInterval(async () => {
      try { if (!await jobs.renew(claim)) attempt.abort(); }
      catch { attempt.abort(); }
    }, 5000);
    try {
      attempt.signal.throwIfAborted();
      const gate = operation => async options => {
        try { return await jobs.controls[operation](claim, runtime, options); }
        catch (error) {
          if (error instanceof ApiError) throw error;
          throw new Error("Research controls are temporarily unavailable");
        }
      };
      const beforeInference = gate("reserve");
      const output = claim.input.mode === "discover"
        ? await runDiscovery(claim.input.question, discover, provider, attempt.signal,
          {beforeInference, beforeCatalog: gate("checkCatalog")})
        : await runResearch(claim.input, blobs, provider, attempt.signal, ocr, {beforeInference,
          beforeEmbedding: () => beforeInference({optionalProvider: provider.embedding}), reusableExtraction: jobs.reusableExtraction});
      if (!attempt.signal.aborted) await jobs.finish(claim, output);
    } catch (error) {
      if (!attempt.signal.aborted) {
        const message = String(error.message).slice(0, 255);
        if (error instanceof ResearchProviderUnavailable) await jobs.retryProvider(claim, error.retryAfterMs, message);
        else await jobs.finish(claim, null, message);
      }
    } finally {
      clearInterval(renew);
      controller = null;
      if (attempt.signal.aborted) await jobs.release(claim);
    }
    return true;
  }
  function pump() {
    if (active || stopped) return;
    clearTimeout(timer);
    active = work().catch(() => false).then(processed => {
      active = null;
      if (!stopped) { timer = setTimeout(pump, processed ? 0 : 1000); timer.unref(); }
    });
  }
  pump();
  return {wake: pump, async close() { stopped = true; clearTimeout(timer); controller?.abort(); await active; }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const provider = researchProvider();
  const targets = webhookTargets();
  const {DATABASE_URL, METIS_LIBRARY_ID, METIS_BLOB_ROOT, METIS_TOPOLOGY_FILE,
    METIS_WORKER_SHARDS, METIS_WORKER_CONCURRENCY} = process.env;
  if (METIS_LIBRARY_ID || !METIS_TOPOLOGY_FILE) uuid(METIS_LIBRARY_ID);
  let worker, webhooks, repairs, close;
  if (METIS_TOPOLOGY_FILE) {
    const {openHosted} = await import("./hosted.mjs");
    const hosted = await openHosted(METIS_TOPOLOGY_FILE);
    close = hosted.close;
    const discover = discoveryCatalog({crossrefSlot: hosted.crossrefRequestSlot});
    try {
      const shards = METIS_WORKER_SHARDS?.trim() ? METIS_WORKER_SHARDS.split(",").map(shard => shard.trim()) : undefined;
      if (METIS_LIBRARY_ID) {
        worker = pollWorker(async () => {
          const context = await hosted.resolveLibrary(METIS_LIBRARY_ID);
          return context && {jobs: context.library.jobs, blobs: context.blobs};
        }, provider, undefined, discover);
        webhooks = startWebhookWorker([{async claim() {
          const context = await hosted.resolveLibrary(METIS_LIBRARY_ID);
          return context ? webhookQueue(context.library.webhooks, METIS_LIBRARY_ID, targets).claim() : null;
        }}], targets);
      } else {
        const concurrency = METIS_WORKER_CONCURRENCY === undefined ? undefined : Number(METIS_WORKER_CONCURRENCY);
        worker = startHostedWorker(hosted.researchQueues(shards), {provider, concurrency, discover});
        webhooks = startWebhookWorker(hosted.webhookQueues(targets, shards), targets);
      }
      repairs = startAttachmentRepairWorker(hosted.attachmentQueues(shards, METIS_LIBRARY_ID));
    } catch (error) {
      await close();
      throw error;
    }
  } else {
    const library = await openLibrary(DATABASE_URL, METIS_LIBRARY_ID);
    close = library.close;
    worker = startWorker(library.jobs, fileBlobs(METIS_BLOB_ROOT ?? join(homedir(), ".metis", "blobs"), METIS_LIBRARY_ID),
      provider, undefined, discoveryCatalog({crossrefSlot: library.crossrefRequestSlot}));
    webhooks = startWebhookWorker([webhookQueue(library.webhooks, METIS_LIBRARY_ID, targets)], targets);
  }
  // Keep the standalone worker alive between jobs when the connection pool is idle.
  const keepAlive = setInterval(() => {}, 60000);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
    clearInterval(keepAlive); await Promise.all([worker.close(), webhooks?.close(), repairs?.close()]); await close();
  });
}
