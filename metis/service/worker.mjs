import {homedir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {openLibrary} from "./library.mjs";
import {fileBlobs} from "./blobs.mjs";
import {researchProvider, runResearch} from "./research.mjs";

export function startWorker(jobs, blobs, provider) {
  let timer, active, controller, stopped = false;
  async function work() {
    const claim = await jobs.claim();
    if (!claim) return false;
    controller = new AbortController();
    if (stopped) controller.abort();
    const renew = setInterval(async () => {
      try { if (!await jobs.renew(claim)) controller?.abort(); }
      catch { controller?.abort(); }
    }, 5000);
    try {
      const output = await runResearch(claim.input, blobs, provider, controller.signal);
      await jobs.finish(claim, output);
    } catch (error) {
      if (!stopped) await jobs.finish(claim, null, String(error.message).slice(0, 255));
    } finally {
      clearInterval(renew);
      controller = null;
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
  if (!provider) throw new Error("Configure METIS_AI_URL and METIS_AI_MODEL");
  const {DATABASE_URL, METIS_LIBRARY_ID, METIS_BLOB_ROOT} = process.env;
  const library = await openLibrary(DATABASE_URL, METIS_LIBRARY_ID);
  const worker = startWorker(library.jobs, fileBlobs(METIS_BLOB_ROOT ?? join(homedir(), ".metis", "blobs"), METIS_LIBRARY_ID), provider);
  // Keep the standalone worker alive between jobs when the connection pool is idle.
  const keepAlive = setInterval(() => {}, 60000);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
    clearInterval(keepAlive); await worker.close(); await library.close();
  });
}
