import {toNodeHandler} from "@modelcontextprotocol/node";
import {createMcpHandler} from "@modelcontextprotocol/server";
import {ApiError} from "../service/errors.mjs";
import {metisApi} from "./api.mjs";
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

export function mcpGateway(origin, address, authenticate) {
  if (!origin) return null;
  const options = {maxRequestBodySize: 2_200_000};
  const handler = createMcpHandler(({authInfo}) => {
    const {backend, library, actor} = authInfo.extra;
    return libraryTools(metisApi({METIS_API_ORIGIN: backend, METIS_LIBRARY_ID: library, METIS_TOKEN: authInfo.token}), actor);
  }, options);
  const serve = toNodeHandler({async fetch(request, input) {
    const response = await handler.fetch(request, input);
    response.headers.set("cache-control", "no-store");
    return response;
  }}, options);
  return {
    endpoint: library => origin.origin + "/v1/libraries/" + library + "/mcp",
    close: () => handler.close(),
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
      // No tool exposes subscriptions. Library change replay is available through list_library_changes.
      // The SDK validates that modern request methods match this header before dispatch.
      if (req.headers["mcp-method"] === "subscriptions/listen") {
        throw new ApiError(400, "Use the library changes tool for change replay.");
      }
      req.auth = {token, clientId: actor.id, scopes: [actor.role], extra: {actor, library, backend: internalOrigin(address())}};
      try { await serve(req, res); }
      finally { delete req.auth; }
    }
  };
}
