import {toNodeHandler} from "@modelcontextprotocol/node";
import {createMcpHandler} from "@modelcontextprotocol/server";
import {ApiError} from "../service/errors.mjs";
import {readBody} from "../service/http-body.mjs";
import {liveAdmission} from "../service/live-admission.mjs";
import {metisApi} from "./api.mjs";
import {changeResourceUri, changeSubscriptionBus, scopeChangeSubscription} from "./live.mjs";
import {libraryTools} from "./tools.mjs";

export function mcpOrigin(value) {
  if (!value) return null;
  const url = URL.parse(value);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (loopback && url.protocol === "http:")) ||
      url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Set METIS_MCP_ORIGIN to an HTTPS origin or a loopback HTTP origin.");
  }
  return url;
}

function internalOrigin(address) {
  const host = {"127.0.0.1": "127.0.0.1", "0.0.0.0": "127.0.0.1", "::1": "[::1]", "::": "[::1]"}[address?.address];
  if (!host) throw new ApiError(503, "The MCP gateway needs a loopback-accessible API listener.");
  return "http://" + host + ":" + address.port;
}

export function mcpGateway(origin, address, authenticate, live) {
  if (!origin) return null;
  const admission = live ?? liveAdmission({gateway: 1024, pending: 128, library: 1024});
  const options = {maxRequestBodySize: 2_200_000};
  function factory({authInfo, era, requestInfo}) {
    const {backend, library, actor} = authInfo.extra;
    const changes = actor.role === "capture" ? undefined : {
      uri: changeResourceUri(library), cursor: actor.changeCursor, subscribe: era === "modern"
    };
    return libraryTools(metisApi({METIS_API_ORIGIN: backend, METIS_LIBRARY_ID: library, METIS_TOKEN: authInfo.token}),
      actor, changes, requestInfo?.signal);
  }
  function nodeHandler(handler) {
    return toNodeHandler({async fetch(request, input) {
      const response = await handler.fetch(request, input);
      response.headers.set("cache-control", "no-store");
      return response;
    }}, options);
  }
  const handler = createMcpHandler(factory, options);
  const serve = nodeHandler(handler);
  const subscriptions = new Set();
  const requests = new Set();
  let closing = false;

  function checkOpen(res) {
    if (!closing) return;
    res.setHeader("retry-after", "1");
    throw new ApiError(503, "The MCP gateway is shutting down.");
  }

  async function listen(req, res, auth, slot) {
    const {actor, library} = auth.extra;
    if (actor.role === "capture") throw new ApiError(403, "A library reader credential is required for subscriptions.");
    const body = await readBody(req, options.maxRequestBodySize);
    if (res.destroyed) return;
    checkOpen(res);
    if (!scopeChangeSubscription(body, library)) return serve(req, res, body);

    // Use the head from before the stream starts so a write during startup still signals the client.
    const after = await actor.changeCursor();
    if (res.destroyed) return;
    checkOpen(res);
    if (!slot.accept(library)) throw new ApiError(429, "Library live connections are busy", {retryAfter: 1});
    const bus = changeSubscriptionBus(library, res, listener => actor.subscribeChanges(after, listener), () => void stream.close());
    const stream = createMcpHandler(factory, {...options, bus});
    subscriptions.add(stream);
    try {
      await nodeHandler(stream)(req, res, body);
    } finally {
      subscriptions.delete(stream);
      await stream.close();
    }
  }

  return {
    endpoint: library => origin.origin + "/v1/libraries/" + library + "/mcp",
    async close() {
      closing = true;
      await Promise.all([...requests, ...Array.from(subscriptions, stream => stream.close())]);
      await handler.close();
    },
    async request(req, res, library) {
      if (req.headers.host?.toLowerCase() !== origin.host ||
          (req.headers.origin !== undefined && req.headers.origin !== origin.origin)) {
        throw new ApiError(403, "Unrecognized MCP host or origin.");
      }
      const token = req.headers.authorization?.match(/^Bearer ([!-~]{32,4096})$/i)?.[1];
      const listening = req.headers["mcp-method"] === "subscriptions/listen";
      checkOpen(res);
      const slot = listening && token ? admission.reserveHttp(res) : null;
      const finish = slot?.begin();
      const accepted = listening ? null : Promise.withResolvers();
      if (accepted) requests.add(accepted.promise);
      try {
        const actor = token && await authenticate(library, token);
        if (res.destroyed) return;
        if (!actor) {
          res.setHeader("www-authenticate", 'Bearer realm="Metis"');
          throw new ApiError(401, "Unauthorized");
        }
        req.auth = {token, clientId: actor.id, scopes: [actor.role], extra: {actor, library, backend: internalOrigin(address())}};
        if (listening) await listen(req, res, req.auth, slot);
        else await serve(req, res);
      } finally {
        if (accepted) {
          requests.delete(accepted.promise);
          accepted.resolve();
        }
        finish?.();
        delete req.auth;
      }
    }
  };
}
