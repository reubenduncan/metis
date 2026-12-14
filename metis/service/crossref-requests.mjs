import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {databaseEpochMs} from "./database.mjs";
import {ApiError} from "./errors.mjs";

const limited = () => new ApiError(502, "Crossref is temporarily limiting requests");

export function crossrefRequestGate(db, table) {
  const row = connection => connection(table).where({id: "crossref"});
  return async ({doi, polite, signal, beforeRequest}, work) => {
    const deadline = performance.now() + 8000;
    const admission = AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
    const column = doi ? "next_doi_ms" : "next_query_ms";
    const spacing = doi ? (polite ? 100 : 200) : (polite ? 334 : 1000);
    const lease = randomUUID();
    let wait;
    try {
      do {
        admission.throwIfAborted();
        wait = await db.transaction(async tx => {
          const slot = await row(tx).forUpdate().first(column, "lease_until", "cooldown_until",
            tx.raw("? as now_ms", [databaseEpochMs(tx)]));
          if (!slot) throw new ApiError(503, "Run the Crossref request migration before enabling discovery");
          admission.throwIfAborted();
          const now = Number(slot.now_ms);
          const busy = Math.min(250, Number(slot.lease_until) - now);
          const remaining = Math.max(busy, Number(slot[column]) - now, Number(slot.cooldown_until) - now);
          if (remaining > 0) return remaining;
          await row(tx).update({lease, lease_until: now + 20_000});
          return 0;
        });
        if (wait > 0) {
          if (wait > deadline - performance.now()) throw limited();
          await delay(wait, undefined, {signal: admission});
        }
      } while (wait > 0);
    } catch (error) {
      signal?.throwIfAborted();
      if (admission.aborted) throw limited();
      throw error;
    }

    let started, cooldown = 0;
    const dispatch = AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]);
    try {
      signal?.throwIfAborted();
      if (admission.aborted) throw limited();
      await beforeRequest?.();
      dispatch.throwIfAborted();
      started = performance.now();
      return await work(dispatch, seconds => { cooldown = Math.max(cooldown, seconds * 1000); });
    } finally {
      // The lease expires if a process exits before it can release its slot.
      const remaining = started === undefined ? 0 : Math.ceil(spacing - (performance.now() - started));
      const released = {lease: null, lease_until: 0};
      if (cooldown > 0) {
        released.cooldown_until = db.raw("greatest(??, ? + ?)", ["cooldown_until", databaseEpochMs(db), cooldown]);
      }
      if (remaining > 0) released[column] = db.raw("? + ?", [databaseEpochMs(db), remaining]);
      await row(db).where({lease}).update(released).catch(() => {});
    }
  };
}
