export function temporaryDraftError(error) {
  return !error.status || error.status >= 500 || [408, 425, 429].includes(error.status);
}

export function draftReplay(queue, {send, changed, conflict, signal}) {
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
            if (await send(entry) === false) return null;
          } catch (error) {
            if (signal.aborted) return "stop";
            if (temporaryDraftError(error)) return "retry";
            if (await block(error.message, conflict?.(entry, error) ?? null)) changed(entry);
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

  return {replay, async stage(entry, previous) {
    signal.throwIfAborted();
    if (!await queue.stage(entry, previous?.key)) return false;
    changed(entry);
    if (navigator.onLine) void replay().catch(() => {});
    return true;
  }};
}
