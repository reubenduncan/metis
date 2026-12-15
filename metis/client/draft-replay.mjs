export function temporaryDraftError(error) {
  return !error.status || error.status >= 500 || [408, 425, 429].includes(error.status);
}

export function draftNeedsSignIn(error) {
  return error.status === 401 || (error.status === 403 && error.details?.code === "session-ended");
}

export const draftSignInStatus = "Sign in again to resume";

export function draftReplay(queue, {send, changed, conflict, receipt, resumeAfterSignIn, signal}) {
  let replaying, again = false, timer, backoff = 1000, authorizationEnded = false;
  signal.addEventListener("abort", () => clearTimeout(timer), {once: true});

  async function drain() {
    do {
      again = false;
      for (const entry of await queue.list()) {
        if (signal.aborted) return;
        const pause = await queue.withPending(entry, false, async ({retryAt, deferUntil, acknowledge, block}) => {
          if (retryAt > Date.now()) return retryAt;
          let result;
          try {
            signal.throwIfAborted();
            result = await send(entry);
            if (result === false) return null;
          } catch (error) {
            if (signal.aborted) return "stop";
            if (resumeAfterSignIn && draftNeedsSignIn(error)) {
              authorizationEnded = true;
              changed(entry);
              return "stop";
            }
            if (temporaryDraftError(error)) {
              const delay = (error.retryAfter ?? 0) * 1000;
              const nextAttempt = Date.now() + Math.max(delay, backoff);
              if (delay > 0) await deferUntil(nextAttempt);
              backoff = Math.min(backoff * 2, 15000);
              return nextAttempt;
            }
            if (await block(error.message, conflict?.(entry, error) ?? null)) changed(entry);
            return [401, 403].includes(error.status) ? "stop" : null;
          }
          const saved = receipt?.(result);
          if (await acknowledge(saved)) changed(entry, true, saved);
          backoff = 1000;
          return null;
        });
        if (typeof pause === "number" && navigator.onLine && !signal.aborted) {
          const delay = Math.max(0, Math.min(pause - Date.now(), 2_147_483_647));
          timer = setTimeout(() => { void replay().catch(() => {}); }, delay);
        }
        if (pause) return;
      }
    } while (again);
  }

  function replay() {
    if (signal.aborted || authorizationEnded || !navigator.onLine) return Promise.resolve();
    if (replaying) { again = true; return replaying; }
    clearTimeout(timer);
    replaying = drain().finally(() => { replaying = null; });
    return replaying;
  }

  return {replay, needsSignIn: () => authorizationEnded, async stage(entry, previous) {
    signal.throwIfAborted();
    if (!await queue.stage(entry, previous?.key, previous?.id)) return false;
    changed(entry);
    if (navigator.onLine) void replay().catch(() => {});
    return true;
  }};
}
