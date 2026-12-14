import {randomUUID} from "node:crypto";
import {databaseEpochMs} from "./database.mjs";
import {ApiError} from "./errors.mjs";

const crawlDelay = 15_000;
const leaseDuration = 60_000;

export function arxivRequestGate(db, table, {delayMs = crawlDelay} = {}) {
  const row = connection => connection(table).where({id: "arxiv"});
  return async work => {
    const lease = randomUUID();
    await db.transaction(async tx => {
      const slot = await row(tx).forUpdate().first("next_ms", "lease_until", tx.raw("? as now_ms", [databaseEpochMs(tx)]));
      if (!slot) throw new ApiError(503, "Run the arXiv request migration before enabling PDF imports");
      const now = Number(slot.now_ms);
      const wait = Math.max(Number(slot.next_ms) - now, Number(slot.lease_until) > now ? 2000 : 0);
      if (wait > 0) throw new ApiError(429, "arXiv requests are paced. Try again shortly.", {retryAfter: Math.ceil(wait / 1000)});
      await row(tx).update({lease, lease_until: now + leaseDuration, next_ms: now + delayMs});
    });
    let cooldown = 0;
    try {
      return await work(seconds => { cooldown = Math.max(cooldown, seconds * 1000); });
    } finally {
      // The lease expires if the gateway stops before releasing its slot.
      await row(db).where({lease}).update({lease: null, lease_until: 0, ...(cooldown > 0 && {
        next_ms: db.raw("greatest(??, ? + ?)", ["next_ms", databaseEpochMs(db), cooldown])
      })}).catch(() => {});
    }
  };
}
