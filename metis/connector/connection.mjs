export function destination(value) {
  const url = new URL(value.origin);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Enter the HTTPS server origin or a loopback HTTP origin.");
  }
  const library = value.library.toLowerCase().trim();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(library)) throw new Error("Enter a library UUID.");
  const token = value.token.trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Enter a browser capture credential from Team access.");
  return {origin: url.origin, library, token};
}

export async function request(config, path, options = {}, timeout = 8000) {
  const endpoint = config.origin + "/v1/libraries/" + config.library + path;
  const response = await fetch(endpoint, {...options, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: {authorization: "Bearer " + config.token, ...options.headers}});
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error ?? "Metis returned HTTP " + response.status);
    error.status = response.status;
    error.retryAfter = response.headers.get("retry-after");
    throw error;
  }
  return body;
}
