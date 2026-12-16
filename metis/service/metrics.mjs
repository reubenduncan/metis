import {timingSafeEqual} from "node:crypto";
import {createServer} from "node:http";

const resources = new Map(Object.entries({
  items: "references", duplicates: "references", "zotero-links": "references", collections: "organization", tags: "organization",
  blobs: "attachments", "pdf-imports": "attachments", "reference-packages": "attachments", capture: "capture", search: "search", discovery: "discovery",
  jobs: "research", research: "research", webhooks: "webhooks", bibliography: "citations", citations: "citations",
  changes: "changes", receipts: "changes", notes: "notes", members: "access", audit: "access", session: "access", mcp: "agents"
}));
const routes = ["ready", "client", "access", "other", ...new Set([...resources.values()].filter(route => route !== "access"))];
const outcomes = ["1xx", "2xx", "3xx", "4xx", "5xx", "aborted"];
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const closeCodes = ["1000", "1001", "1006", "1008", "1011", "1012", "1013", "other"];
const tokenFormat = /^[0-9a-f]{64}$/;

function metricsKey(token) {
  if (typeof token !== "string" || !tokenFormat.test(token)) {
    throw new Error("Set METIS_METRICS_TOKEN to a separate 64-character hexadecimal token");
  }
  return Buffer.from(token, "hex");
}

export function routeGroup(url) {
  const path = url.split("?", 1)[0];
  if (path === "/ready" || path.startsWith("/ready/shards/")) return "ready";
  if (path.startsWith("/auth/")) return "access";
  if (path === "/" || path.startsWith("/pdfjs/") ||
      ["/library.css", "/library.mjs", "/reader.mjs", "/openapi.yaml", "/events.schema.json"].includes(path)) return "client";
  const [, version, libraries, , resource, , subresource] = path.split("/", 7);
  if (version !== "v1" || libraries !== "libraries") return "other";
  if ((resource === "items" || resource === "capture") && subresource === "pdf") return "attachments";
  if (resource === "items" && subresource === "package") return "attachments";
  return resources.get(resource) ?? "other";
}

export function gatewayMetrics() {
  const http = new Map(routes.map(route => [route, {
    outcomes: new Map(outcomes.map(outcome => [outcome, 0])), buckets: Array(bounds.length).fill(0), count: 0, sum: 0
  }]));
  const feeds = new Map(["events", "notes"].map(channel => [channel, {
    open: 0, authenticated: 0, closes: new Map(closeCodes.map(code => [code, 0]))
  }]));
  let inflight = 0;

  function request(req, res) {
    const series = http.get(routeGroup(req.url ?? ""));
    const started = performance.now();
    inflight++;
    res.once("close", () => {
      inflight--;
      const outcome = res.writableFinished ? Math.floor(res.statusCode / 100) + "xx" : "aborted";
      series.outcomes.set(outcome, series.outcomes.get(outcome) + 1);
      if (outcome === "aborted") return;
      const seconds = (performance.now() - started) / 1000;
      const bucket = bounds.findIndex(bound => seconds <= bound);
      if (bucket !== -1) series.buckets[bucket]++;
      series.count++;
      series.sum += seconds;
    });
  }

  function socket(channel, connection) {
    const series = feeds.get(channel);
    let authenticated = false;
    series.open++;
    connection.once("close", n => {
      series.open--;
      if (authenticated) series.authenticated--;
      const key = String(n);
      const code = series.closes.has(key) ? key : "other";
      series.closes.set(code, series.closes.get(code) + 1);
    });
    return () => {
      authenticated = true;
      series.authenticated++;
    };
  }

  function render(pools, uploads, live) {
    const lines = [];
    function family(name, type, help, samples) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const sample of samples) lines.push(name + sample);
    }
    family("metis_http_requests_in_flight", "gauge", "HTTP requests currently in flight.", [" " + inflight]);
    family("metis_http_requests_total", "counter", "HTTP requests by route group and response outcome.",
      [...http].flatMap(([route, series]) => [...series.outcomes].map(([outcome, count]) => `{route="${route}",outcome="${outcome}"} ${count}`)));
    family("metis_http_request_duration_seconds", "histogram", "Time to complete an HTTP response by route group.",
      [...http].flatMap(([route, {buckets, count, sum}]) => {
        let cumulative = 0;
        const samples = bounds.map((bound, index) => {
          cumulative += buckets[index];
          return `_bucket{route="${route}",le="${bound}"} ${cumulative}`;
        });
        samples.push(`_bucket{route="${route}",le="+Inf"} ${count}`, `_sum{route="${route}"} ${sum}`, `_count{route="${route}"} ${count}`);
        return samples;
      }));
    family("metis_websocket_connections", "gauge", "Open WebSocket connections by channel.",
      [...feeds].map(([channel, series]) => `{channel="${channel}"} ${series.open}`));
    family("metis_websocket_authenticated_connections", "gauge", "Open WebSocket connections that authenticated.",
      [...feeds].map(([channel, series]) => `{channel="${channel}"} ${series.authenticated}`));
    family("metis_websocket_disconnects_total", "counter", "WebSocket disconnects by channel and close code.",
      [...feeds].flatMap(([channel, series]) => [...series.closes].map(([code, count]) => `{channel="${channel}",code="${code}"} ${count}`)));
    if (live) {
      const transports = [["websocket", live.websocket], ["mcp", live.mcp], ["changes", live.changes], ["notes", live.noteWaits]];
      family("metis_live_connections", "gauge", "Open live connections by transport.",
        transports.map(([transport, {open}]) => `{transport="${transport}"} ${open}`));
      family("metis_live_authentication_slots_used", "gauge", "Shared slots reserved for live authentication.", [" " + live.pending]);
      family("metis_live_admission_capacity", "gauge", "Shared live admission limit by scope.",
        Object.entries(live.capacity).map(([scope, count]) => `{scope="${scope}"} ${count}`));
      family("metis_live_admission_rejections_total", "counter", "Live connections refused due to capacity by transport and scope.",
        transports.flatMap(([transport, {rejected}]) =>
          Object.entries(rejected).map(([scope, count]) => `{transport="${transport}",scope="${scope}"} ${count}`)));
      family("metis_websocket_authentication_slots_used", "gauge", "Slots reserved for WebSocket authentication.", [" " + live.websocket.pending]);
      family("metis_websocket_admission_capacity", "gauge", "Shared live admission limit used for WebSockets by scope.",
        Object.entries(live.capacity).map(([scope, count]) => `{scope="${scope}"} ${count}`));
      family("metis_websocket_admission_rejections_total", "counter", "WebSocket connections refused due to capacity.",
        Object.entries(live.websocket.rejected).map(([scope, count]) => `{scope="${scope}"} ${count}`));
    }
    if (pools.length) {
      family("metis_database_pool_connections", "gauge", "Database connections in the SQL pool by state.",
        pools.flatMap(({pool, used, idle}) => [`{pool="${pool}",state="used"} ${used}`, `{pool="${pool}",state="idle"} ${idle}`]));
      family("metis_database_pool_capacity", "gauge", "Maximum connections in the SQL pool.",
        pools.map(({pool, capacity}) => `{pool="${pool}"} ${capacity}`));
      family("metis_database_pool_waiting", "gauge", "Requests waiting for a connection from the SQL pool.",
        pools.map(({pool, waiting}) => `{pool="${pool}"} ${waiting}`));
    }
    if (uploads) {
      family("metis_attachment_uploads_in_flight", "gauge", "Uploads holding a staging reservation.", [" " + uploads.count]);
      family("metis_attachment_upload_capacity", "gauge", "Maximum concurrent uploads on the gateway.", [" " + uploads.capacity.count]);
      family("metis_attachment_upload_staging_reserved_bytes", "gauge", "Bytes reserved for local attachment staging.", [" " + uploads.bytes]);
      family("metis_attachment_upload_staging_capacity_bytes", "gauge", "Gateway byte limit for local attachment staging.", [" " + uploads.capacity.bytes]);
      family("metis_attachment_upload_rejections_total", "counter", "Uploads refused because staging is busy.",
        Object.entries(uploads.rejected).map(([scope, count]) => `{scope="${scope}"} ${count}`));
    }
    return lines.join("\n") + "\n";
  }

  return {request, socket, render};
}

export function metricsSettings(env = process.env) {
  if (!env.METIS_METRICS_PORT) return null;
  const port = Number(env.METIS_METRICS_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid METIS_METRICS_PORT");
  return {port, host: env.METIS_METRICS_BIND || "127.0.0.1", key: metricsKey(env.METIS_METRICS_TOKEN)};
}

export function metricsServer(metrics, {key}, pools, admission, live) {
  return createServer({headersTimeout: 5000, requestTimeout: 10000}, (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.method !== "GET" || req.url !== "/metrics") return res.writeHead(404).end();
    const supplied = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!tokenFormat.test(supplied ?? "") || !timingSafeEqual(key, Buffer.from(supplied, "hex"))) {
      return res.writeHead(401, {"www-authenticate": 'Bearer realm="Metis metrics"'}).end();
    }
    res.writeHead(200, {"content-type": "text/plain; version=0.0.4; charset=utf-8"});
    res.end(metrics.render(pools(), admission?.snapshot(), live?.snapshot()));
  });
}
