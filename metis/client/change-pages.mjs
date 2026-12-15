const retryable = new Set([408, 425, 429, 502, 503, 504]);
const maximumCursor = 9223372036854775807n;

export function retryableChangeResponse(status) { return retryable.has(status); }

export function validChangeCursor(cursor) {
  return typeof cursor === "string" && /^\d{1,19}$/.test(cursor) && BigInt(cursor) <= maximumCursor;
}

function parseCursor(cursor) {
  if (!validChangeCursor(cursor)) throw new RangeError("Pass the last applied change cursor as a decimal string.");
  return BigInt(cursor);
}

async function pause(ms, signal) {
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

export async function* changePages({read, readHead, after, wait = 25, signal, retrying}) {
  let cursor = after === undefined && readHead ? undefined : parseCursor(after);
  if (!Number.isInteger(wait) || wait < 1 || wait > 25) throw new RangeError("Wait must be an integer from 1 to 25 seconds.");
  let backoff = 250;
  while (!signal?.aborted) {
    const started = performance.now();
    const timeout = AbortSignal.timeout(cursor === undefined ? 8000 : (wait + 8) * 1000);
    const attempt = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let page;
    try {
      if (cursor === undefined) {
        const head = await readHead(attempt);
        cursor = parseCursor(head?.cursor);
        page = {changes: []};
      } else page = await read(String(cursor), wait, attempt);
    } catch (error) {
      if (signal?.aborted) return;
      if (!timeout.aborted && !(error instanceof TypeError) && !retryableChangeResponse(error?.status)) throw error;
      retrying?.();
      await pause(Math.max(retryDelay(error?.retryAfter), backoff) + Math.random() * backoff / 4, signal);
      backoff = Math.min(backoff * 2, 15_000);
      continue;
    }
    if (signal?.aborted) return;
    if (!Array.isArray(page?.changes)) throw new Error("The Metis change page is missing its receipts.");
    let expected = cursor;
    for (const receipt of page.changes) {
      if (receipt?.cursor !== String(++expected) || expected > maximumCursor) {
        throw new Error(`The Metis change page is missing cursor ${expected}.`);
      }
    }
    backoff = 250;
    yield {changes: page.changes, after: String(cursor), cursor: String(expected)};
    cursor = expected;
    if (!page.changes.length) await pause(250 - (performance.now() - started), signal);
  }
}
