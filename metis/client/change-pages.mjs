import {pauseLiveRead, retryLiveRead} from "./live-http.mjs";
const maximumCursor = 9223372036854775807n;

export function validChangeCursor(cursor) {
  return typeof cursor === "string" && /^\d{1,19}$/.test(cursor) && BigInt(cursor) <= maximumCursor;
}

function parseCursor(cursor) {
  if (!validChangeCursor(cursor)) throw new RangeError("Pass the last applied change cursor as a decimal string.");
  return BigInt(cursor);
}

export async function* changePages({read, readHead, after, wait = 25, signal, retrying}) {
  let cursor = after === undefined && readHead ? undefined : parseCursor(after);
  if (!Number.isInteger(wait) || wait < 1 || wait > 25) throw new RangeError("Wait must be an integer from 1 to 25 seconds.");
  while (!signal?.aborted) {
    const started = performance.now();
    let page;
    try {
      if (cursor === undefined) {
        const head = await retryLiveRead(readHead, {timeoutMs: 8000, signal, retrying});
        cursor = parseCursor(head?.cursor);
        page = {changes: []};
      } else page = await retryLiveRead(attempt => read(String(cursor), wait, attempt),
        {timeoutMs: (wait + 8) * 1000, signal, retrying});
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
    if (signal?.aborted) return;
    if (!Array.isArray(page?.changes)) throw new Error("The Metis change page is missing its receipts.");
    let expected = cursor;
    for (const receipt of page.changes) {
      if (receipt?.cursor !== String(++expected) || expected > maximumCursor) {
        throw new Error(`The Metis change page is missing cursor ${expected}.`);
      }
    }
    yield {changes: page.changes, after: String(cursor), cursor: String(expected)};
    cursor = expected;
    if (!page.changes.length) await pauseLiveRead(250 - (performance.now() - started), signal);
  }
}
