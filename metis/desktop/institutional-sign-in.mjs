import {createHash, randomBytes} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import {libraryAddress} from "../agents/connection.mjs";
import {desktopSessionToken} from "../service/members.mjs";

function plain(res, status) {
  res.writeHead(status, {"content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff"});
  return res;
}

async function request(url, signal, body) {
  const response = await fetch(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: "error",
    ...(body && {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)})});
  if (!response.ok) { await response.body?.cancel(); return {status: response.status}; }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 4096) throw new Error("Unexpected response from the shared library.");
    chunks.push(chunk);
  }
  return {status: response.status, value: JSON.parse(Buffer.concat(chunks))};
}

export async function signInWithInstitution(input, openBrowser, cancel) {
  const {origin} = libraryAddress(input ?? {});
  const lifetime = AbortSignal.timeout(10 * 60 * 1000);
  const signal = AbortSignal.any([cancel, lifetime]);
  const verifier = randomBytes(32).toString("base64url"), state = randomBytes(32).toString("base64url");
  const callback = Promise.withResolvers();
  let local, reply, server, delivered = false, connected = false;
  const interrupt = () => callback.reject(signal.reason);
  try {
    const {value: capabilities} = await request(origin + "/auth/session", signal);
    if (capabilities?.desktop !== true) throw new Error("This shared library does not offer institutional desktop sign-in.");
    if (capabilities.origin !== origin) throw new Error("Enter the public server address configured for institutional sign-in.");
    server = createServer((req, res) => {
      const url = URL.parse(req.url, local);
      if (req.method !== "GET" || req.headers.host !== new URL(local).host || url?.origin !== local || url.pathname !== "/metis-sign-in") {
        plain(res, 404).end("Unknown desktop sign-in route.");
        return;
      }
      const code = url.searchParams.get("code"), error = url.searchParams.get("error");
      if (delivered || url.searchParams.get("state") !== state || (code ? code.length > 3000 : !error)) {
        plain(res, 400).end("This sign-in response does not match the current Metis request.");
        return;
      }
      delivered = true;
      reply = res;
      callback.resolve({code, error});
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    local = "http://127.0.0.1:" + server.address().port;
    const redirect = local + "/metis-sign-in";
    const launch = new URL(origin + "/auth/desktop/start");
    launch.search = new URLSearchParams({library: input.library, redirect_uri: redirect, state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url")});
    signal.throwIfAborted();
    signal.addEventListener("abort", interrupt, {once: true});
    callback.promise.catch(() => {});
    await openBrowser(launch.href);
    const {code, error} = await callback.promise;
    if (error === "denied") throw new Error("This institutional account does not have access to the library.");
    if (!code || error) throw new Error("Institutional sign-in did not finish. Try again.");
    const {status, value} = await request(origin + "/auth/desktop/exchange", signal, {code, verifier, redirect, state});
    if (status === 403) throw new Error("This institutional account does not have access or the sign-in code has already been used.");
    if (!desktopSessionToken.test(value?.token ?? "")) throw new Error("The shared library did not finish institutional sign-in.");
    connected = true;
    return {origin, library: input.library, token: value.token, remember: input.remember === true};
  } catch (error) {
    if (cancel.aborted) throw new Error("Institutional sign-in was cancelled.");
    if (lifetime.aborted) throw new Error("Institutional sign-in timed out. Try again in Metis.");
    if (error instanceof TypeError) throw new Error("Could not reach the shared library for sign-in.");
    throw error;
  } finally {
    signal.removeEventListener("abort", interrupt);
    if (reply && !reply.destroyed) await new Promise(resolve => {
      plain(reply, connected ? 200 : 400).end(connected ? "Signed in. You can close this tab and return to Metis."
        : "Sign-in could not finish. Return to Metis for details.", resolve);
    });
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
