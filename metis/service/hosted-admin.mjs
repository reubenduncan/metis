import {timingSafeEqual} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import {pathToFileURL} from "node:url";
import {databaseUnavailable} from "./database.mjs";
import {ApiError} from "./errors.mjs";
import {openHosted} from "./hosted.mjs";
import {readBody} from "./http-body.mjs";

const tokenFormat = /^[0-9a-f]{64}$/;
const path = "/v1/hosted";

function operatorKey(token) {
  if (typeof token !== "string" || !tokenFormat.test(token)) {
    throw new Error("Set METIS_HOSTED_ADMIN_TOKEN to a dedicated 64-character hexadecimal token");
  }
  return Buffer.from(token, "hex");
}

export function hostedAdminServer(hosted, token) {
  const key = operatorKey(token);
  function matches(value) {
    return typeof value === "string" && tokenFormat.test(value) && timingSafeEqual(key, Buffer.from(value, "hex"));
  }

  return createServer({headersTimeout: 5000, requestTimeout: 10000}, async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    try {
      const url = new URL(req.url, "http://localhost");
      const {method} = req;
      if (method === "GET" && url.pathname === "/ready") {
        const ready = await hosted.ready().catch(() => false);
        res.statusCode = ready ? 200 : 503;
        res.end(JSON.stringify({ready}));
        return;
      }
      if (!matches(req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1])) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="Metis hosted operator"');
        throw new ApiError(401, "Operator authentication required");
      }
      let result;
      const library = url.pathname.startsWith(path + "/libraries/") && url.pathname.slice((path + "/libraries/").length);
      if (method === "GET" && url.pathname === path + "/shards") {
        result = {shards: hosted.listShards()};
      } else if (method === "GET" && url.pathname === path + "/libraries") {
        const limit = url.searchParams.get("limit");
        result = await hosted.listPlacements({after: url.searchParams.get("after") ?? undefined,
          shard: url.searchParams.get("shard") ?? undefined, limit: limit === null ? undefined : Number(limit)});
      } else if (library && !library.includes("/") && method === "GET") {
        result = await hosted.getPlacement(library);
        if (!result) throw new ApiError(404, "Library placement not found");
      } else if (library && !library.includes("/") && method === "PUT") {
        const {shard, ownerToken} = await readBody(req, 1024);
        if (matches(ownerToken)) throw new ApiError(400, "Use a separate token for the library owner");
        result = await hosted.provision(library, shard, ownerToken);
      } else {
        throw new ApiError(404, "Unknown operator route");
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      const known = error instanceof ApiError;
      const unavailable = !known && databaseUnavailable(error);
      res.statusCode = known ? error.status : unavailable ? 503 : 500;
      if (unavailable || res.statusCode === 503 && error.details?.retryAfter) {
        res.setHeader("retry-after", String(known ? error.details.retryAfter : 1));
      }
      res.end(JSON.stringify({error: known ? error.message : unavailable ? "Hosted database is temporarily unavailable" : "Operator request failed"}));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {METIS_TOPOLOGY_FILE, METIS_HOSTED_ADMIN_TOKEN, METIS_HOSTED_ADMIN_BIND = "127.0.0.1"} = process.env;
  const port = Number(process.env.METIS_HOSTED_ADMIN_PORT ?? 8093);
  if (!METIS_TOPOLOGY_FILE) throw new Error("Configure METIS_TOPOLOGY_FILE for hosted administration");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid METIS_HOSTED_ADMIN_PORT");
  operatorKey(METIS_HOSTED_ADMIN_TOKEN);
  const hosted = await openHosted(METIS_TOPOLOGY_FILE);
  const server = hostedAdminServer(hosted, METIS_HOSTED_ADMIN_TOKEN);
  try {
    server.listen(port, METIS_HOSTED_ADMIN_BIND);
    await once(server, "listening");
  } catch (error) {
    await hosted.close();
    throw error;
  }
  const stop = () => server.close(() => { void hosted.close(); });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
}
