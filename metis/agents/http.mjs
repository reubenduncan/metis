import {toNodeHandler} from "@modelcontextprotocol/node";
import {createMcpHandler} from "@modelcontextprotocol/server";
import {ApiError} from "../service/errors.mjs";
import {readBody} from "../service/http-body.mjs";
import {metisApi} from "./api.mjs";
import {changeResourceUri, changeSubscriptionBus} from "./live.mjs";
import {libraryTools} from "./tools.mjs";

const maxSubscriptions = 1024;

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

export function mcpGateway(origin, address, authenticate) {
  if (!origin) return null;
  const options = {maxRequestBodySize: 2_200_000};
  function factory({authInfo, era}) {
    const {backend, library, actor} = authInfo.extra;
    const changes = actor.role === "capture" ? undefined : {
      uri: changeResourceUri(library), cursor: actor.changeCursor, subscribe: era === "modern"
    };
    return libraryTools(metisApi({METIS_API_ORIGIN: backend, METIS_LIBRARY_ID: library, METIS_TOKEN: authInfo.token}), actor, changes);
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
  let closing = false, subscriptionRequests = 0;

  async function listen(req, res, auth) {
    const {actor, library} = auth.extra;
    if (actor.role === "capture") throw new ApiError(403, "A library reader credential is required for subscriptions.");
    const body = await readBody(req, options.maxRequestBodySize);
    const filter = body.method === "subscriptions/listen" && body.params?.notifications;
    const requested = filter?.resourceSubscriptions;
    if (!Array.isArray(requested) || !requested.every(uri => typeof uri === "string")) return serve(req, res, body);
    filter.resourceSubscriptions = requested.filter(uri => uri === changeResourceUri(library)).slice(0, 1);
    if (!filter.resourceSubscriptions.length) return serve(req, res, body);

    if (closing) throw new ApiError(503, "The MCP gateway is shutting down.");
    if (subscriptionRequests >= maxSubscriptions) throw new ApiError(429, "MCP subscriptions are busy.", {retryAfter: 1});
    subscriptionRequests++;
    let stream;
    try {
      // Read the head before acknowledging the stream, so its WebSocket can
      // catch up on edits made during startup.
      const after = await actor.changeCursor();
      if (res.destroyed) return;
      if (closing) throw new ApiError(503, "The MCP gateway is shutting down.");
      const bus = changeSubscriptionBus({...auth.extra, token: auth.token}, after, res, () => void stream.close());
      // This handler and bus live for exactly one authenticated listen request.
      stream = createMcpHandler(factory, {...options, bus});
      subscriptions.add(stream);
      await nodeHandler(stream)(req, res, body);
    }
    finally {
      subscriptionRequests--;
      if (stream) {
        subscriptions.delete(stream);
        await stream.close();
      }
    }
  }

  return {
    endpoint: library => origin.origin + "/v1/libraries/" + library + "/mcp",
    async close() {
      closing = true;
      await Promise.all([handler.close(), ...Array.from(subscriptions, stream => stream.close())]);
    },
    async request(req, res, library) {
      if (req.headers.host?.toLowerCase() !== origin.host ||
          (req.headers.origin !== undefined && req.headers.origin !== origin.origin)) {
        throw new ApiError(403, "Unrecognized MCP host or origin.");
      }
      const token = req.headers.authorization?.match(/^Bearer ([!-~]{32,4096})$/i)?.[1];
      const actor = token && await authenticate(library, token);
      if (!actor) {
        res.setHeader("www-authenticate", 'Bearer realm="Metis"');
        throw new ApiError(401, "Unauthorized");
      }
      req.auth = {token, clientId: actor.id, scopes: [actor.role], extra: {actor, library, backend: internalOrigin(address())}};
      try {
        if (req.headers["mcp-method"] === "subscriptions/listen") await listen(req, res, req.auth);
        else await serve(req, res);
      }
      finally { delete req.auth; }
    }
  };
}
