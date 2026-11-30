import {startWorker} from "./worker.mjs";
import {researchProvider} from "./research.mjs";
import {fileBlobs} from "./blobs.mjs";
import {readFile} from "node:fs/promises";
import {homedir} from "node:os";
import {join} from "node:path";
import {pipeline} from "node:stream/promises";
import {assembleDocument, splitDocument} from "../citations/document.mjs";
import {catalog, render} from "../citations/render.mjs";
import {serveNotes} from "./notes.mjs";
import http from "node:http";
import {createHash, timingSafeEqual} from "node:crypto";
import {pathToFileURL} from "node:url";
import {ApiError, openLibrary} from "./library.mjs";
import {encodeTransfer, decodeTransfer} from "../citations/manifest.mjs";

async function readBody(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new ApiError(415, "Expected application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_200_000) throw new ApiError(413, "Request exceeds size limit");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ApiError(400, "Invalid JSON object");
  }
}

export function api(library, libraryId, token, blobRoot = process.env.METIS_BLOB_ROOT ?? join(homedir(), ".metis", "blobs"), provider = researchProvider()) {
  if (typeof token !== "string" || token.length < 32) throw new Error("Configure a token of at least 32 characters");
  const blobs = fileBlobs(blobRoot, libraryId);
  const worker = provider && process.env.METIS_AI_WORKER !== "external" ? startWorker(library.jobs, blobs, provider) : null;
  const hash = value => createHash("sha256").update(value).digest();
  const assets = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/library.css", ["library.css", "text/css"]],
    ["/library.mjs", ["build/library.mjs", "text/javascript"]]
  ]);
  const expected = hash("Bearer " + token);
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    try {
      if (req.method === "GET" && req.url === "/ready") {
        const ready = await library.ready().catch(() => false);
        res.statusCode = ready ? 200 : 503;
        res.end(JSON.stringify({ready}));
        return;
      }
      const asset = assets.get(req.url);
      if (req.method === "GET" && asset) {
        res.setHeader("content-security-policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("content-type", asset[1]);
        res.end(await readFile(new URL("../client/" + asset[0], import.meta.url)));
        return;
      }
      if (!timingSafeEqual(expected, hash(req.headers.authorization ?? ""))) throw new ApiError(401, "Unauthorized");
      const url = new URL(req.url, "http://localhost");
      const [, version, libraries, scope, resource, id, ...rest] = url.pathname.split("/");
      if (version !== "v1" || libraries !== "libraries" || scope !== libraryId || (rest.length && !(resource === "jobs" && rest.length === 1 && rest[0] === "retry"))) throw new ApiError(404, "Unknown route");
      let output;
      if (resource === "research" && id === "capabilities" && req.method === "GET") {
        output = {enabled: Boolean(provider), model: provider?.model ?? null, modes: ["find", "parse", "summarise", "analyse"]};
      } else if (resource === "jobs" && !id && req.method === "POST") {
        if (!provider) throw new ApiError(503, "Configure a research provider for this library");
        output = await library.jobs.submit(req.headers["idempotency-key"], await readBody(req));
        worker?.wake();
        res.statusCode = 202;
      } else if (resource === "jobs" && id && !rest.length && req.method === "GET") {
        output = await library.jobs.job(id);
      } else if (resource === "jobs" && id && !rest.length && req.method === "DELETE") {
        output = await library.jobs.cancel(id);
      } else if (resource === "jobs" && id && rest[0] === "retry" && req.method === "POST") {
        if (!provider) throw new ApiError(503, "Configure a research provider for this library");
        output = await library.jobs.retry(id);
        worker?.wake();
      } else if (resource === "blobs" && id && req.method === "PUT") {
        output = await blobs.put(id, req);
      } else if (resource === "blobs" && id && req.method === "GET") {
        const {size, stream} = await blobs.open(id);
        res.setHeader("content-type", "application/octet-stream");
        res.setHeader("content-length", size);
        res.setHeader("content-disposition", "attachment");
        await pipeline(stream, res);
        return;
      } else if (resource === "items" && !id && req.method === "GET") {
        output = await library.list(url.searchParams.get("after"), url.searchParams.get("q") ?? "");
      } else if (resource === "items" && id && req.method === "GET") output = await library.get(id);
      else if (resource === "items" && id && req.method === "PUT") {
        const body = await readBody(req);
        output = await library.put(id, req.headers["idempotency-key"], body.baseRevision, body.data);
      } else if (resource === "changes" && !id && req.method === "GET") {
        output = {changes: await library.changes(url.searchParams.get("after") ?? "0")};
      } else if (resource === "citations" && id === "export" && req.method === "POST") {
        const body = await readBody(req);
        if (!Array.isArray(body.clusters) || body.clusters.length > 1000 ||
            body.clusters.some(cluster => !Array.isArray(cluster?.references))) throw new ApiError(400, "Invalid clusters");
        const ids = new Set(body.clusters.flatMap(cluster => cluster.references.map(ref => ref?.id)));
        if (ids.size > 1000) throw new ApiError(400, "Too many sources");
        const items = [];
        for (const itemId of ids) items.push((await library.get(itemId)).data);
        try { output = {marker: encodeTransfer({...body, items})}; }
        catch (error) { throw new ApiError(422, error.message); }
      } else if (resource === "citations" && id === "styles" && req.method === "GET") {
        output = catalog();
      } else if (resource === "citations" && id === "render" && req.method === "POST") {
        const {marker} = await readBody(req);
        try { output = render(decodeTransfer(marker)); }
        catch { throw new ApiError(422, "Invalid transfer or unavailable citation style"); }
      } else if (resource === "citations" && id === "refresh" && req.method === "POST") {
        const {markers} = await readBody(req);
        try {
          const {manifest, repaired} = assembleDocument(markers);
          const {citations, bibliography} = render(manifest);
          const transfers = splitDocument(manifest);
          output = {occurrences: citations.map((entry, index) => ({...entry, marker: transfers[index]})),
            bibliography, repaired};
        } catch (error) { throw new ApiError(422, error.message); }
      } else if (resource === "citations" && id === "decode" && req.method === "POST") {
        const {marker} = await readBody(req);
        try { output = decodeTransfer(marker); }
        catch { throw new ApiError(422, "Invalid citation transfer"); }
      } else throw new ApiError(404, "Unknown route");
      res.end(JSON.stringify(output));
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      res.statusCode = error instanceof ApiError ? error.status : 500;
      res.end(JSON.stringify({error: res.statusCode === 500 ? "Internal service error" : error.message}));
    }
  });
  const disconnectNotes = serveNotes(server, library, libraryId, token => timingSafeEqual(expected, hash("Bearer " + token)));
  server.on("close", () => { void worker?.close(); });
  server.shutdown = async () => {
    await worker?.close();
    disconnectNotes();
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {DATABASE_URL, METIS_LIBRARY_ID, METIS_TOKEN} = process.env;
  const library = await openLibrary(DATABASE_URL, METIS_LIBRARY_ID);
  const server = api(library, METIS_LIBRARY_ID, METIS_TOKEN);
  server.listen(Number(process.env.PORT ?? 8091), process.env.METIS_BIND ?? "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.shutdown().finally(() => library.close()));
}
