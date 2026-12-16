import {changePages} from "../client/change-pages.mjs";
import {retryableLiveResponse} from "../client/live-http.mjs";
import {libraryConnection} from "./connection.mjs";

async function readChanges(fetch, url, authorization, signal) {
  const response = await fetch(url, {headers: {authorization, accept: "application/json"}, signal, redirect: "manual", cache: "no-store"});
  if (response.status === 200) return response.json();

  const retryAfter = response.headers.get("retry-after") ?? undefined;
  let body;
  if (retryableLiveResponse(response.status)) await response.body?.cancel().catch(() => {});
  else body = await response.json().catch(() => undefined);
  throw Object.assign(new Error(body?.error ?? `Metis returned HTTP ${response.status} while following library changes.`),
    {status: response.status, details: body?.details, retryAfter});
}

export async function* watchChanges(connection, {after, wait = 25, signal} = {}) {
  const {base, authorization} = libraryConnection(connection);
  const fetch = connection.fetch ?? globalThis.fetch;
  const read = (cursor, seconds, attempt) => {
    const query = new URLSearchParams({after: cursor, wait: String(seconds)});
    return readChanges(fetch, new URL(base + "/changes?" + query), authorization, attempt);
  };
  for await (const {changes} of changePages({read, after, wait, signal})) {
    for (const receipt of changes) {
      if (signal?.aborted) return;
      yield receipt;
    }
  }
}
