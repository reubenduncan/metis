import {isUuid} from "../service/errors.mjs";

export class MetisRequestError extends Error {
  constructor(message, {status, details, retryAfter} = {}) {
    super(message);
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export function metisApi(env = process.env) {
  let origin;
  try { origin = new URL(env.METIS_API_ORIGIN); }
  catch { throw new Error("Set METIS_API_ORIGIN to the Metis service origin."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Use an HTTPS Metis origin or a loopback HTTP origin, with only its hostname and port.");
  }
  const {METIS_LIBRARY_ID: library, METIS_TOKEN: token} = env;
  if (!isUuid(library)) throw new Error("Set METIS_LIBRARY_ID to a lowercase library UUID.");
  if (typeof token !== "string" || token.length < 32 || /[^!-~]/.test(token)) {
    throw new Error("Set METIS_TOKEN to the library credential.");
  }
  const base = origin.origin + "/v1/libraries/" + library;
  return async function request(path, {method = "GET", query, body, key, signal} = {}) {
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(name, value);
    const deadline = AbortSignal.timeout(15000);
    let response, output;
    try {
      response = await fetch(url, {method, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: {authorization: "Bearer " + token, accept: "application/json",
          ...(body !== undefined && {"content-type": "application/json"}), ...(key && {"idempotency-key": key})},
        body: body === undefined ? undefined : JSON.stringify(body)});
      if (response.headers.get("content-type")?.split(";", 1)[0] === "application/json") output = await response.json();
      else await response.body?.cancel();
    } catch {
      throw new MetisRequestError(signal?.aborted ? "The Metis request was cancelled." :
        deadline.aborted ? "The Metis request timed out." : "Could not complete the request to the configured Metis service.");
    }
    if (!response.ok) throw new MetisRequestError(output?.error ?? "Metis returned HTTP " + response.status, {
      status: response.status, details: output?.details, retryAfter: response.headers.get("retry-after") ?? undefined
    });
    if (!output || typeof output !== "object" || Array.isArray(output)) throw new MetisRequestError("Metis did not return a JSON object.");
    return output;
  };
}
