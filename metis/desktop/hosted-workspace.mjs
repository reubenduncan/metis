import {createHash, randomBytes, timingSafeEqual} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {WebSocket, WebSocketServer} from "ws";
import {libraryConnection} from "../agents/connection.mjs";
import {maxChangeWaitSeconds} from "../service/changes.mjs";
import {isUuid} from "../service/errors.mjs";
import {httpErrorIdHeader} from "../service/http-errors.mjs";
import {desktopSessionToken} from "../service/members.mjs";
import {replaceProfileFile} from "./profile.mjs";

const prefix = "/desktop/shared";
const requestHeaders = ["content-type", "content-length", "idempotency-key", "range", "if-range", "x-metis-filename"];
const responseHeaders = ["accept-ranges", "content-length", "content-range", "etag", "retry-after",
  "x-metis-reference-package-version", "x-metis-reference-package-archived-pdfs", httpErrorIdHeader];
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const safeMedia = /^(?:application\/(?:json|pdf|ris|x-bibtex|zip)|text\/(?:plain|x-research-info-systems|x-bibtex))(?:;|$)/i;

function workspace(input) {
  if (!input || typeof input.token !== "string" || input.token.length > 4096) throw new Error("Enter a library access token.");
  const {origin, path, base, authorization} = libraryConnection(input);
  const member = input.institutionalMember;
  if (member !== undefined && (!isUuid(member) || !desktopSessionToken.test(input.token))) throw new Error("Invalid institutional library member.");
  const identity = member ? "institution:" + member : authorization;
  return {origin, library: input.library, token: input.token, path, base, authorization, institutionalMember: member,
    draftKey: createHash("sha256").update(base + "\n" + identity).digest("hex"), capability: randomBytes(32).toString("hex")};
}

function matches(value, capability) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) &&
    timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(capability, "hex"));
}

function relayError(res, status, error) {
  res.writeHead(status, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff"});
  res.end(JSON.stringify({error}));
}

export function hostedWorkspace(home, credentialStore) {
  const file = join(home, "shared-library.json");
  const sockets = new WebSocketServer({noServer: true, maxPayload: 360_000, perMessageDeflate: false});
  let selected, closing = false;

  function disconnect() {
    for (const socket of sockets.clients) socket.terminate();
  }

  function choose(target) {
    selected?.abort.abort();
    disconnect();
    selected = target ? {...target, abort: new AbortController()} : undefined;
  }

  async function endInstitutionalSession(target) {
    if (!target?.institutionalMember) return;
    try {
      const response = await fetch(target.origin + "/auth/desktop/sign-out", {method: "POST", redirect: "error",
        signal: AbortSignal.timeout(1500), headers: {authorization: target.authorization, "content-type": "application/json"},
        body: JSON.stringify({library: target.library})});
      await response.body?.cancel();
    } catch { /* The session will expire at the server if the device is offline. */ }
  }

  function route(raw) {
    if (!raw?.startsWith(prefix + "/")) return null;
    return URL.parse(raw, "http://127.0.0.1");
  }

  function remotePath(url, target) {
    const path = url.pathname.slice(prefix.length);
    return target && path.startsWith(target.path + "/") ? path + url.search : null;
  }

  async function forward(req, res, url, target) {
    if (closing) {
      relayError(res, 503, "The desktop is closing the shared library.");
      return;
    }
    const path = remotePath(url, target);
    if (!path || !matches(req.headers.authorization?.slice(7), target.capability) || !req.headers.authorization.startsWith("Bearer ")) {
      relayError(res, 401, "No shared workspace session");
      return;
    }
    if (!methods.has(req.method)) { relayError(res, 405, "Unsupported library request"); return; }
    const headers = {authorization: target.authorization, "accept-encoding": "identity"};
    for (const name of requestHeaders) if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    const closed = new AbortController();
    res.once("close", () => closed.abort());
    const read = req.method === "GET" || req.method === "HEAD";
    const resource = url.pathname.slice(prefix.length + target.path.length);
    const heldRead = resource === "/changes" || /^\/notes\/[a-f0-9-]{36}\/changes$/.test(resource);
    const requestedWait = req.method === "GET" && heldRead && url.searchParams.get("wait");
    const wait = /^\d{1,2}$/.test(requestedWait) ? Number(requestedWait) : 0;
    const readTimeout = 8000 + Math.min(wait, maxChangeWaitSeconds) * 1000;
    const timeout = read && !path.startsWith(target.path + "/blobs/") && !url.pathname.endsWith("/package") ? readTimeout : 120000;
    try {
      const upstream = await fetch(target.origin + path, {method: req.method, headers, redirect: "manual",
        signal: AbortSignal.any([target.abort.signal, closed.signal, AbortSignal.timeout(timeout)]),
        ...(!read && {body: req, duplex: "half"})});
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        relayError(res, 502, "The shared library redirected the request.");
        return;
      }
      const contentType = upstream.headers.get("content-type") ?? "";
      const outbound = {"content-type": safeMedia.test(contentType) ? contentType : "application/octet-stream",
        "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store"};
      for (const name of responseHeaders) {
        if (name === "content-length" && upstream.headers.has("content-encoding")) continue;
        const value = upstream.headers.get(name);
        if (value !== null) outbound[name] = value;
      }
      res.writeHead(upstream.status, outbound);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else relayError(res, 503, "The shared library could not be reached.");
    }
  }

  function upgrade(req, stream, head) {
    const url = route(req.url);
    if (!url) {
      if (req.url?.startsWith(prefix + "/")) stream.destroy();
      return;
    }
    const target = selected;
    const path = remotePath(url, target);
    if (!path || url.search || !/^\/(?:events|notes\/[0-9a-f-]+)$/.test(path.slice(target.path.length))) {
      stream.destroy();
      return;
    }
    sockets.handleUpgrade(req, stream, head, peer => {
      let upstream;
      const deadline = setTimeout(() => peer.close(1008, "Authentication required"), 5000);
      const close = (code, reason) => {
        if (peer.readyState === WebSocket.OPEN) peer.close(code >= 1000 && code !== 1005 && code !== 1006 ? code : 1013, reason);
      };
      peer.on("error", () => peer.terminate());
      peer.on("close", () => { clearTimeout(deadline); upstream?.terminate(); });
      peer.once("message", (bytes, binary) => {
        clearTimeout(deadline);
        let message;
        try { if (!binary) message = JSON.parse(bytes); } catch {}
        if (selected !== target || message?.type !== "auth" || !matches(message.token, target.capability)) return close(1008, "Unauthorized");
        const endpoint = new URL(target.origin + path);
        endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
        upstream = new WebSocket(endpoint, {handshakeTimeout: 10000, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false});
        upstream.on("error", () => close(1013, "Shared library unavailable"));
        upstream.on("close", (code, reason) => close(code, reason));
        upstream.on("open", () => upstream.send(JSON.stringify({type: "auth", token: target.token,
          after: message.after, deltas: message.deltas, presence: message.presence, heartbeat: message.heartbeat})));
        const send = (dest, data, isBinary) => {
          if (dest.readyState !== WebSocket.OPEN || dest.bufferedAmount > 4 * 1024 * 1024) {
            close(1013, "Reconnect to the shared library");
            return;
          }
          dest.send(data, {binary: isBinary});
        };
        upstream.on("message", (data, isBinary) => send(peer, data, isBinary));
        peer.on("message", (data, isBinary) => send(upstream, data, isBinary));
      });
    });
  }

  return {
    get session() {
      if (selected) return {library: selected.library, token: selected.capability, base: prefix + selected.path,
        draftKey: selected.draftKey, origin: selected.origin, ...(selected.institutionalMember && {institutional: true})};
    },
    async resume() {
      let stored;
      try { stored = JSON.parse(await readFile(file, "utf8")); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      if (stored?.ciphertext == null) return;
      const {result} = await credentialStore.open(Buffer.from(stored.ciphertext, "base64"));
      choose(workspace(JSON.parse(result)));
    },
    async connect(input, signal) {
      let target = workspace({origin: input?.origin, library: input?.library, token: input?.token});
      const deadline = AbortSignal.timeout(8000);
      let response;
      try { response = await fetch(target.base + "/session", {headers: {authorization: target.authorization},
        redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline}); }
      catch { throw new Error("Could not connect to the shared library."); }
      let actor;
      try { if (response.ok) actor = await response.json(); }
      finally { await response.body?.cancel().catch(() => {}); }
      if (!["owner", "editor", "reader"].includes(actor?.role)) throw new Error("Use a valid reader, editor or owner credential for this library.");
      if (desktopSessionToken.test(target.token)) target = workspace({...target, institutionalMember: actor.id});
      const sealed = input.remember === true && await credentialStore?.seal(JSON.stringify({origin: target.origin, library: target.library,
        token: target.token, institutionalMember: target.institutionalMember}));
      signal?.throwIfAborted();
      await replaceProfileFile(file, {ciphertext: sealed ? sealed.toString("base64") : null});
      const previous = selected;
      choose(target);
      if (previous?.token !== target.token) await endInstitutionalSession(previous);
      return Boolean(sealed);
    },
    async useLocal() {
      await replaceProfileFile(file, {ciphertext: null});
      const previous = selected;
      choose();
      await endInstitutionalSession(previous);
    },
    ownsUpgrade(req) { return req.url?.startsWith(prefix + "/"); },
    attach(server) { server.on("upgrade", upgrade); },
    disconnect,
    intercept(req, res) {
      const url = route(req.url);
      return url && forward(req, res, url, selected);
    },
    close() {
      if (closing) return;
      closing = true;
      choose();
      sockets.close();
    }
  };
}
