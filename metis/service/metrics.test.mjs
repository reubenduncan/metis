import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {WebSocket} from "ws";
import {ApiError} from "./errors.mjs";
import {httpErrorIdHeader} from "./http-errors.mjs";
import {gatewayMetrics, metricsServer, metricsSettings} from "./metrics.mjs";
import {apiServer} from "./server.mjs";
import {liveAdmission, liveAdmissionSettings} from "./live-admission.mjs";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("gateway metrics use a separate credential and report bounded HTTP outcomes and latency", async t => {
  const token = randomBytes(32).toString("hex"), libraryToken = randomBytes(32).toString("hex");
  const scope = randomUUID(), id = randomUUID(), query = randomUUID();
  assert.equal(metricsSettings({}), null);
  assert.throws(() => metricsSettings({METIS_METRICS_PORT: "-1"}), /METIS_METRICS_PORT/);
  assert.throws(() => metricsSettings({METIS_METRICS_PORT: "9093"}), /METIS_METRICS_TOKEN/);
  const settings = metricsSettings({METIS_METRICS_PORT: "9093", METIS_METRICS_TOKEN: token, METIS_METRICS_BIND: ""});
  assert.equal(settings.host, "127.0.0.1");
  const log = t.mock.method(console, "error", () => {});

  const started = Promise.withResolvers(), release = Promise.withResolvers(), aborted = Promise.withResolvers();
  let blockingProbe = false, unexpected = false;
  const metrics = gatewayMetrics();
  assert.equal(liveAdmissionSettings({}), null);
  assert.throws(() => liveAdmissionSettings({METIS_LIVE_CONNECTIONS: "0"}), /METIS_LIVE_CONNECTIONS/);
  const live = liveAdmission(liveAdmissionSettings({METIS_LIVE_PENDING_CONNECTIONS: "1"}, true));
  const gateway = apiServer(() => {
    if (unexpected) throw Object.assign(new Error(`SQL includes private reference ${id}\nBearer ${libraryToken}`), {code: "23505"});
    throw new ApiError(503, "Library temporarily unavailable");
  }, {
    metrics, live, identitySettings: null, provider: null, discover: null, region: "east",
    async ready() {
      if (blockingProbe) {
        started.resolve();
        await release.promise;
      }
      return true;
    }
  });
  gateway.on("request", (_req, res) => {
    if (blockingProbe) res.once("close", () => aborted.resolve());
  });
  const monitor = metricsServer(metrics, settings, () => [{pool: "directory", used: 0, idle: 1, waiting: 2, capacity: 3}], null, live);
  t.after(async () => {
    release.resolve();
    await Promise.all([gateway.shutdown(), new Promise(resolve => monitor.close(resolve))]);
  });
  const [api, server] = await Promise.all([listen(gateway), listen(monitor)]);
  const headers = {authorization: "Bearer " + token};
  const getMetrics = () => fetch(server + "/metrics", {headers});
  assert.equal((await fetch(server + "/metrics")).status, 401);
  assert.equal((await fetch(server + "/metrics", {headers: {authorization: "Bearer " + libraryToken}})).status, 401);
  assert.equal((await fetch(api + "/metrics", {headers})).status, 401);
  assert.equal((await fetch(api + "/ready")).status, 200);
  const base = api + "/v1/libraries/" + scope;
  const events = base.replace("http:", "ws:") + "/events";
  const pending = new WebSocket(events, {handshakeTimeout: 3000});
  await once(pending, "open");
  const blocked = new WebSocket(events, {handshakeTimeout: 3000});
  const [, rejection] = await once(blocked, "unexpected-response");
  rejection.resume();
  blocked.on("error", () => {});
  blocked.terminate();
  assert.equal(rejection.statusCode, 429);
  assert.equal((await fetch(base + "/items/" + id + "?q=" + query, {headers})).status, 503);
  assert.equal((await fetch(base + "/items/" + id + "/pdf/" + "a".repeat(64))).status, 401);
  assert.equal((await fetch(base + "/pdf-imports/" + id + "/" + "a".repeat(64), {method: "PUT"})).status, 401);
  assert.equal((await fetch(base + "/nonexistent-" + query)).status, 401);
  assert.equal(log.mock.callCount(), 0);
  unexpected = true;
  const failedTransfer = await fetch(base + "/reference-packages?private=" + query, {method: "POST", headers: {
    ...headers, "content-type": "application/zip", "idempotency-key": randomUUID()
  }, body: "Private ZIP contents"});
  assert.equal(failedTransfer.status, 500);
  const errorId = failedTransfer.headers.get(httpErrorIdHeader);
  assert.match(errorId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await failedTransfer.json(), {error: "Internal service error"});
  assert.equal(log.mock.callCount(), 1);
  const [entry] = log.mock.calls[0].arguments;
  const {source, ...diagnostic} = JSON.parse(entry);
  assert.match(source, /^service\/metrics\.test\.mjs:\d+:\d+$/);
  assert.deepEqual(diagnostic, {event: "metis_http_error", id: errorId, region: "east", method: "POST", route: "attachments", code: "23505"});
  for (const value of [id, token, libraryToken, query, scope, "Private ZIP contents", "SQL includes"]) assert.ok(!entry.includes(value));

  blockingProbe = true;
  const controller = new AbortController();
  const interrupted = fetch(api + "/ready", {signal: controller.signal}).catch(error => error);
  await started.promise;
  assert.match(await (await getMetrics()).text(), /^metis_http_requests_in_flight 1$/m);
  controller.abort();
  assert.equal((await interrupted).name, "AbortError");
  await aborted.promise;
  release.resolve();
  const snapshot = await getMetrics();
  assert.match(snapshot.headers.get("content-type"), /^text\/plain; version=0\.0\.4/);
  assert.equal(snapshot.headers.get("cache-control"), "no-store");
  const text = await snapshot.text();
  assert.match(text, /^metis_http_requests_in_flight 0$/m);
  assert.match(text, /^metis_http_requests_total\{route="ready",outcome="2xx"\} 1$/m);
  assert.match(text, /^metis_http_requests_total\{route="ready",outcome="aborted"\} 1$/m);
  assert.match(text, /^metis_http_requests_total\{route="references",outcome="5xx"\} 1$/m);
  assert.match(text, /^metis_http_requests_total\{route="attachments",outcome="4xx"\} 2$/m);
  assert.match(text, /^metis_http_requests_total\{route="attachments",outcome="5xx"\} 1$/m);
  assert.match(text, /^metis_http_requests_total\{route="other",outcome="4xx"\} 2$/m);
  assert.match(text, /^metis_http_request_duration_seconds_bucket\{route="ready",le="\+Inf"\} 1$/m);
  assert.match(text, /^metis_http_request_duration_seconds_count\{route="ready"\} 1$/m);
  assert.match(text, /^metis_websocket_authentication_slots_used 1$/m);
  assert.match(text, /^metis_websocket_admission_capacity\{scope="pending"\} 1$/m);
  assert.match(text, /^metis_websocket_admission_rejections_total\{scope="pending"\} 1$/m);
  assert.match(text, /^metis_live_connections\{transport="websocket"\} 1$/m);
  assert.match(text, /^metis_live_connections\{transport="mcp"\} 0$/m);
  assert.match(text, /^metis_live_authentication_slots_used 1$/m);
  assert.match(text, /^metis_database_pool_waiting\{pool="directory"\} 2$/m);
  assert.match(text, /^metis_database_pool_capacity\{pool="directory"\} 3$/m);
  for (const value of [token, libraryToken, scope, id, query, "nonexistent-", "a".repeat(64)]) {
    assert.ok(!text.includes(value));
  }
});
