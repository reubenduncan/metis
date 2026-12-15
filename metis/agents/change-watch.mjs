import {libraryConnection} from "./connection.mjs";

const retryable = new Set([408, 425, 429, 502, 503, 504]);
const maximumCursor = 9223372036854775807n;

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

async function readChanges(fetch, url, authorization, signal) {
  const response = await fetch(url, {headers: {authorization, accept: "application/json"}, signal, redirect: "manual", cache: "no-store"});
  if (response.status === 200) return response.json();

  const retryAfter = response.headers.get("retry-after") ?? undefined;
  let body;
  if (retryable.has(response.status)) await response.body?.cancel().catch(() => {});
  else body = await response.json().catch(() => undefined);
  throw Object.assign(new Error(body?.error ?? `Metis returned HTTP ${response.status} while following library changes.`),
    {status: response.status, details: body?.details, retryAfter});
}

export async function* watchChanges(connection, {after, wait = 25, signal} = {}) {
  const {base, authorization} = libraryConnection(connection);
  const fetch = connection.fetch ?? globalThis.fetch;
  if (typeof after !== "string" || !/^\d{1,19}$/.test(after) || BigInt(after) > maximumCursor) {
    throw new RangeError("Pass the last applied change cursor as a decimal string.");
  }
  if (!Number.isInteger(wait) || wait < 1 || wait > 25) throw new RangeError("Wait must be an integer from 1 to 25 seconds.");
  let cursor = BigInt(after), backoff = 250;
  while (!signal?.aborted) {
    const started = performance.now();
    const timeout = AbortSignal.timeout((wait + 8) * 1000);
    const attempt = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const query = new URLSearchParams({after: String(cursor), wait: String(wait)});
    let page;
    try {
      page = await readChanges(fetch, new URL(base + "/changes?" + query), authorization, attempt);
    } catch (error) {
      if (signal?.aborted) return;
      if (!timeout.aborted && !(error instanceof TypeError) && !retryable.has(error?.status)) throw error;
      const hint = error?.retryAfter ?? "";
      const delay = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
      const retryDelay = Number.isFinite(delay) ? delay : 0;
      await pause(Math.max(retryDelay, backoff) + Math.random() * backoff / 4, signal);
      backoff = Math.min(backoff * 2, 15_000);
      continue;
    }
    if (!Array.isArray(page?.changes)) throw new Error("The Metis change page is missing its receipts.");
    let expected = cursor;
    for (const receipt of page.changes) {
      if (receipt?.cursor !== String(++expected) || expected > maximumCursor) {
        throw new Error(`The Metis change page is missing cursor ${expected}.`);
      }
    }
    backoff = 250;
    for (const receipt of page.changes) {
      if (signal?.aborted) return;
      cursor++;
      yield receipt;
    }
    if (!page.changes.length) await pause(250 - (performance.now() - started), signal);
  }
}
