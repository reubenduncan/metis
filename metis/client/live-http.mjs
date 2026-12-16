const retryable = new Set([408, 425, 429, 502, 503, 504]);

export function retryableLiveResponse(status) { return retryable.has(status); }

export async function pauseLiveRead(ms, signal) {
  const until = performance.now() + ms;
  while (!signal?.aborted && until > performance.now()) {
    await new Promise(resolve => {
      const timer = setTimeout(finish, Math.min(until - performance.now(), 2_147_483_647));
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      }
      signal?.addEventListener("abort", finish, {once: true});
    });
  }
}

function retryDelay(hint) {
  const delay = /^\d+$/.test(hint) || typeof hint === "number" ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
  return Number.isFinite(delay) ? delay : 0;
}

export async function retryLiveRead(read, {timeoutMs, signal, retrying}) {
  let backoff = 250;
  for (;;) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const attempt = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try { return await read(attempt); }
    catch (error) {
      signal?.throwIfAborted();
      if (!timeout.aborted && !(error instanceof TypeError) && !retryableLiveResponse(error?.status)) throw error;
      retrying?.();
      await pauseLiveRead(Math.max(retryDelay(error?.retryAfter), backoff) + Math.random() * backoff / 4, signal);
      backoff = Math.min(backoff * 2, 15_000);
    }
  }
}

export function httpFallback(follow, finished) {
  let timer, active;
  return {
    get active() { return Boolean(active); },
    schedule() {
      if (active || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const controller = active = new AbortController();
        function complete() {
          if (active !== controller) return;
          active = undefined;
          finished();
        }
        void follow(controller.signal).then(complete, complete);
      }, 1000 + Math.random() * 1000);
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
      active?.abort();
      active = undefined;
    }
  };
}
