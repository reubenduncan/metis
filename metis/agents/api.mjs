import {libraryConnection} from "./connection.mjs";

export class MetisRequestError extends Error {
  constructor(message, {status, details, retryAfter} = {}) {
    super(message);
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export function metisApi(env = process.env) {
  const {base, authorization} = libraryConnection({origin: env.METIS_API_ORIGIN, library: env.METIS_LIBRARY_ID, token: env.METIS_TOKEN});
  return async function request(path, {method = "GET", query, body, pdf, key, signal, timeoutMs = 15000, allowNoContent = false} = {}) {
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(name, value);
    const deadline = AbortSignal.timeout(timeoutMs);
    let response, output;
    try {
      response = await fetch(url, {method, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: {authorization, accept: "application/json",
          ...(pdf && {"content-type": "application/pdf",
            ...(pdf.filename && {"x-metis-filename": encodeURIComponent(pdf.filename.toWellFormed())})}),
          ...(body !== undefined && {"content-type": "application/json"}), ...(key && {"idempotency-key": key})},
        body: pdf ? pdf.bytes : body === undefined ? undefined : JSON.stringify(body)});
      if (allowNoContent && response.status === 204) return null;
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
