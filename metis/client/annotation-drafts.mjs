import {editQueue} from "./edit-queue.mjs";

export function temporaryAnnotationError(error) {
  return !error.status || error.status >= 500 || [408, 425, 429].includes(error.status);
}

export function annotationPage(annotations, drafts) {
  const rows = new Map(annotations.map(annotation => [annotation.id, {annotation}]));
  for (const draft of drafts) {
    const current = draft.conflict?.current ?? rows.get(draft.id)?.annotation;
    const proposed = draft.method === "PUT" ? {...draft.body, id: draft.id} : current ?? draft.original;
    rows.set(draft.id, {annotation: proposed, current, draft});
  }
  return [...rows.values()];
}

export async function annotationDrafts(base, identity, {send, changed, signal}) {
  const queue = await editQueue(base + "/annotation-drafts", identity);
  let replaying, again = false, timer, backoff = 1000;
  signal.addEventListener("abort", () => clearTimeout(timer), {once: true});

  async function drain() {
    do {
      again = false;
      for (const entry of await queue.list()) {
        if (signal.aborted) return;
        const pause = await queue.withPending(entry, false, async (acknowledge, block) => {
          try {
            signal.throwIfAborted();
            await send(entry);
          } catch (error) {
            if (signal.aborted) return "stop";
            if (temporaryAnnotationError(error)) return "retry";
            const current = error.status === 409 && error.details?.current;
            const same = entry.body.baseRevision > 0 && current?.item === entry.item && current.id === entry.id &&
              current.attachment === entry.attachment && current.page === entry.page;
            if (await block(error.message, same ? {current} : null)) changed(entry);
            return [401, 403].includes(error.status) ? "stop" : null;
          }
          if (await acknowledge()) changed(entry, true);
          backoff = 1000;
          return null;
        });
        if (pause === "retry" && navigator.onLine && !signal.aborted) {
          timer = setTimeout(() => { void replay().catch(() => {}); }, backoff);
          backoff = Math.min(backoff * 2, 15000);
        }
        if (pause) return;
      }
    } while (again);
  }

  function replay() {
    clearTimeout(timer);
    if (signal.aborted) return Promise.resolve();
    if (replaying) { again = true; return replaying; }
    replaying = drain().finally(() => { replaying = null; });
    return replaying;
  }

  async function stage(entry, previous) {
    signal.throwIfAborted();
    if (!await queue.stage(entry, previous?.key)) throw new Error("This annotation already has a pending change.");
    changed(entry);
    void replay().catch(() => {});
  }

  return {
    list: queue.list,
    temporary: temporaryAnnotationError,
    async page(annotations, item, attachment, page) {
      const entries = (await queue.list()).filter(draft => draft.item === item && draft.attachment === attachment && draft.page === page);
      return annotationPage(annotations, entries);
    },
    replay,
    stage: entry => stage(entry),
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This draft changed. Review the current annotation.");
      changed(entry, true);
    },
    retry(entry) {
      const {error, conflict, ...pending} = entry;
      return stage(pending, entry);
    },
    resolve(entry) {
      const {error, conflict: {current}, ...pending} = entry;
      const {kind, quote, rects, revision: baseRevision} = current;
      const body = entry.method === "DELETE" ? {baseRevision} :
        {kind, quote, rects, baseRevision, attachment: entry.attachment, page: entry.page, comment: entry.body.comment};
      return stage({...pending, key: crypto.randomUUID(), body, original: current}, entry);
    }
  };
}
