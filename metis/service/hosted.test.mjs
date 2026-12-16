import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {on, once} from "node:events";
import {mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile} from "node:fs/promises";
import {createServer, request as streamRequest} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {setTimeout as delay} from "node:timers/promises";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {database, databaseEpochMs, databasePoolStats, databaseReadiness} from "./database.mjs";
import {backup, restore} from "./backup.mjs";
import {fileBlobs} from "./blobs.mjs";
import {openHosted} from "./hosted.mjs";
import {hostedAdminServer} from "./hosted-admin.mjs";
import {apiServer} from "./server.mjs";
import {owner as ownerActor, tokenDigest} from "./members.mjs";
import {runResearch} from "./research.mjs";
import {startHostedWorker} from "./worker.mjs";
import {startWebhookWorker, webhookTargets} from "./webhooks.mjs";
import {uploadAdmission} from "./upload-admission.mjs";
import {liveAdmission} from "./live-admission.mjs";
import {workerPlacements} from "./fence.mjs";
import {crossrefCatalog} from "./discovery.mjs";
import {replayMove} from "./move-delta.mjs";

const requiresShards = {
  skip: !process.env.RESTORE_DATABASE_URL && "Requires two test databases",
  timeout: 30000
};

async function hostedFixture(t, {west = "west", east = "east", provider = null, discover = null, dailyRequests, targets,
  researchConcurrency, identitySettings} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "metis-hosted-"));
  const leftUrl = process.env.DATABASE_URL, rightUrl = process.env.RESTORE_DATABASE_URL;
  const env = {DIRECTORY_URL: leftUrl, WEST_URL: leftUrl, EAST_URL: rightUrl,
    METIS_LIBRARY_RESEARCH_CONCURRENCY: researchConcurrency === undefined ? undefined : String(researchConcurrency)};
  assert.notEqual(leftUrl, rightUrl);
  const file = join(dir, "topology.json");
  const westFiles = join(dir, "west"), eastFiles = join(dir, "east");
  await writeFile(file, JSON.stringify({directoryEnv: "DIRECTORY_URL", shards: [
    {id: west, region: "europe", databaseEnv: "WEST_URL", blobRoot: westFiles, maxConnections: 3},
    {id: east, region: "asia", databaseEnv: "EAST_URL", blobRoot: eastFiles, maxConnections: 3}
  ]}));
  const sockets = [];
  const runners = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const {server, hosted} of runners) {
      if (server?.listening) await server.shutdown();
      await hosted.close();
    }
    await rm(dir, {recursive: true, force: true});
  });
  const hosted = await openHosted(file, env);
  runners.push({hosted});
  await hosted.migrate();
  async function replica() {
    const runner = {hosted: await openHosted(file, env)};
    runners.push(runner);
    return runner;
  }
  async function gateway(admission, live) {
    const runner = await replica();
    const {hosted: frontend} = runner;
    const server = runner.server = apiServer(frontend.resolveLibrary, {
      ready: frontend.ready, readyShard: frontend.readyShard, provider, discover, dailyRequests, targets, admission, live, identitySettings
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  return {hosted, replica, gateway, sockets, leftUrl, rightUrl, westFiles, eastFiles, dir};
}

function request(origin, library, endpoint, {method = "GET", body, key = randomUUID(), token} = {}) {
  return fetch(origin + "/v1/libraries/" + library + endpoint, {
    method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": key}
  });
}

function distinctWorkerShards() {
  const suffix = randomUUID().slice(0, 8);
  return {west: "workers-west-" + suffix, east: "workers-east-" + suffix};
}

test("regional topology validation rejects any shard using private file storage", async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-regional-storage-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, "topology.json");
  await writeFile(path, JSON.stringify({directoryEnv: "DATABASE_URL", shards: [
    {id: "object", region: "west", databaseEnv: "DATABASE_URL", objectStorage: {bucket: "shared-attachments", region: "us-east-1"}},
    {id: "local", region: "east", databaseEnv: "DATABASE_URL", blobRoot: root}
  ]}));
  await assert.rejects(openHosted(path, {DATABASE_URL: "postgresql://metis@127.0.0.1:1/metis", METIS_REQUIRE_OBJECT_STORAGE: "1"}),
    /Configure shared objectStorage for regional shard local/);
});

test("hosted Crossref requests share pacing and upstream cooldown across gateways", requiresShards, async t => {
  const {hosted, replica, leftUrl} = await hostedFixture(t);
  const {hosted: peer} = await replica();
  const starts = [];
  const entered = Promise.withResolvers();
  const fetcher = async url => {
    const query = url.searchParams.get("query.bibliographic");
    starts.push({query, time: performance.now()});
    if (starts.length === 1) {
      entered.resolve();
      await delay(50);
      return new Response(null, {status: 429, headers: {"retry-after": "1"}});
    }
    if (query === "long cooldown") return new Response(null, {status: 429, headers: {"retry-after": "20"}});
    return Response.json({message: {items: [{DOI: "10.5555/fixture", title: ["A study"], type: "journal-article"}]}});
  };
  const catalog = runtime => crossrefCatalog({enabled: true, email: "", requestSlot: runtime.crossrefRequestSlot, fetcher});
  const first = catalog(hosted)(new URLSearchParams({q: "one"}), {beforeRequest: () => delay(125)});
  await Promise.race([entered.promise, first]);
  const controller = new AbortController();
  const cancelled = catalog(peer)(new URLSearchParams({q: "cancelled"}), {signal: controller.signal});
  const observedCancellation = assert.rejects(cancelled, {name: "AbortError"});
  controller.abort();
  await observedCancellation;
  const second = catalog(peer)(new URLSearchParams({q: "two"}), {beforeRequest: () => delay(150)});
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.results[0].data.DOI, "10.5555/fixture");
  assert.equal(two.results[0].data.DOI, "10.5555/fixture");
  assert.deepEqual(starts.map(({query}) => query).sort(), ["one", "one", "two"]);
  assert.ok(starts[1].time - starts[0].time >= 1000, "The second request must honor the upstream cooldown");
  assert.ok(starts[2].time - starts[1].time >= 960, "Public search starts must be spaced one second apart");
  const denied = new Error("Discovery disabled while waiting");
  await assert.rejects(catalog(peer)(new URLSearchParams({q: "denied"}), {beforeRequest() { throw denied; }}), denied);
  assert.equal(starts.length, 3);

  const db = database(leftUrl);
  const slot = () => db("metis_hosted_crossref_requests").where({id: "crossref"});
  try {
    await assert.rejects(catalog(hosted)(new URLSearchParams({q: "long cooldown"})),
      error => error.status === 502 && error.details?.retryAfter === 20);
    await assert.rejects(catalog(peer)(new URLSearchParams({doi: "10.5555/fixture"})), {status: 502});
    assert.equal(starts.length, 4);
    // An abandoned lease from another gateway must expire on the directory database clock.
    await slot().update({cooldown_until: 0, lease: randomUUID(), lease_until: db.raw("? - 1", [databaseEpochMs(db)])});
    assert.equal(await peer.crossrefRequestSlot({doi: true}, () => "recovered"), "recovered");
  } finally {
    try { await slot().update({cooldown_until: 0}); }
    finally { await db.destroy(); }
  }
});

test("shard readiness checks SQL writers and shares concurrent probes", requiresShards, async t => {
  const {gateway, leftUrl} = await hostedFixture(t);
  const origin = await gateway();
  for (const path of ["/ready", "/ready/shards/west", "/ready/shards/east"]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {ready: true});
  }
  assert.equal((await fetch(origin + "/ready/shards/unknown")).status, 404);

  const sql = database(leftUrl, {maxConnections: 1});
  t.after(() => sql.destroy());
  const {writer: probe, schema} = databaseReadiness(sql, "metis_libraries");
  const pg = sql.client.config.client === "pg";
  let queries = 0;
  sql.on("query", ({sql}) => { if (sql.includes("schema_check")) queries++; });
  assert.deepEqual(await Promise.all([probe(), probe(), probe()]), [true, true, true]);
  assert.equal(queries, 1);
  await sql.raw(pg ? "set default_transaction_read_only = on" : "set session transaction read only");
  await delay(550);
  assert.equal(await probe(), false);
  assert.equal(await schema({recheck: true}), true);
  await sql.raw(pg ? "set default_transaction_read_only = off" : "set session transaction read write");
  await delay(550);
  assert.equal(await probe(), true);

  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const blocker = sql.transaction(async () => {
    held.resolve();
    await release.promise;
  });
  try {
    await held.promise;
    await delay(550);
    assert.deepEqual(await Promise.all([probe(), probe()]), [false, false]);
    assert.equal(await probe(), false);
    assert.equal(databasePoolStats(sql, "readiness-test").waiting, 1);
  } finally {
    release.resolve();
    await blocker;
  }
});

test("a candidate serves migrated shards and waits for every required migration on an older shard", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const {hosted, replica, gateway, rightUrl} = await hostedFixture(t, {west, east});
  const [current, upgrading] = await Promise.all([west, east].map(async shard => {
    const id = randomUUID(), token = randomBytes(32).toString("hex");
    await hosted.provision(id, shard, token);
    return {id, token};
  }));
  const {library} = await hosted.resolveLibrary(upgrading.id);
  const {id: job} = await library.jobs.submit(randomUUID(), {mode: "discover", question: "Find a source after the shard upgrade"});
  const writer = database(rightUrl);
  t.after(() => writer.destroy());
  const ledger = () => writer("metis_migrations");
  const missing = await ledger().where({name: "032_reference_aliases.cjs"}).first();
  assert.ok(missing);
  const future = "999_" + randomUUID() + ".cjs";
  await writer.transaction(async tx => {
    await tx("metis_migrations").where({id: missing.id}).delete();
    await tx("metis_migrations").insert({name: future, batch: missing.batch, migration_time: new Date()});
  });
  try {
    const candidate = await replica();
    const origin = await gateway();
    assert.equal((await fetch(origin + "/ready")).status, 200);
    assert.equal((await fetch(origin + "/ready/shards/" + west)).status, 200);
    assert.equal((await fetch(origin + "/ready/shards/" + east)).status, 503);
    const blocked = await request(origin, upgrading.id, "/items", {token: upgrading.token});
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get("retry-after"), "1");
    assert.equal((await request(origin, current.id, "/items", {token: current.token})).status, 200);
    await assert.rejects(candidate.hosted.provision(randomUUID(), east, randomBytes(32).toString("hex")), {status: 503});
    const [queue] = candidate.hosted.researchQueues([east]);
    assert.equal(await queue.claim({canDiscover: true}), null);
    assert.equal((await library.jobs.job(job)).state, "queued");

    // The candidate accepts a newer ledger once its own missing migration is present.
    await ledger().insert(missing);
    await delay(550);
    assert.equal((await fetch(origin + "/ready/shards/" + east)).status, 200);
    assert.equal((await request(origin, upgrading.id, "/items", {token: upgrading.token})).status, 200);
    const resumed = await queue.claim({canDiscover: true});
    assert.equal(resumed.claim.id, job);
    await resumed.jobs.finish(resumed.claim, {candidates: []});
  } finally {
    await writer.transaction(async tx => {
      await tx("metis_migrations").insert(missing).onConflict("id").ignore();
      await tx("metis_migrations").where({name: future}).delete();
    });
  }
});

test("an incomplete placement schema keeps a new gateway out of rotation", requiresShards, async t => {
  const {hosted, gateway, leftUrl} = await hostedFixture(t);
  const id = randomUUID(), token = randomBytes(32).toString("hex");
  await hosted.provision(id, "west", token);
  const writer = database(leftUrl);
  t.after(() => writer.destroy());
  const ledger = () => writer("metis_placement_migrations");
  const missing = await ledger().where({name: "005_crossref_requests.cjs"}).first();
  assert.ok(missing);
  const existing = await gateway();
  const ready = await fetch(existing + "/ready");
  assert.deepEqual(await ready.json(), {ready: true});
  await ledger().where({id: missing.id}).delete();
  try {
    // Placement readiness must sample a fresh result even inside the probe cache window.
    const stale = await fetch(existing + "/ready");
    assert.equal(stale.status, 503);
    assert.deepEqual(await stale.json(), {ready: false});
    const origin = await gateway();
    for (const path of ["/ready", "/ready/shards/west", "/ready/shards/east"]) {
      const response = await fetch(origin + path);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {ready: false});
    }
    const blocked = await request(origin, id, "/items", {token});
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get("retry-after"), "1");
  } finally { await ledger().insert(missing); }
});

async function runOperator(t, hosted, token) {
  const server = hostedAdminServer(hosted, token);
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("hosted live feeds share connection budgets and preserve collaboration in neighboring libraries", requiresShards, async t => {
  const {hosted, gateway, sockets} = await hostedFixture(t);
  const [busy, neighbor, distant] = await Promise.all(["west", "west", "east"].map(async shard => {
    const id = randomUUID(), token = randomBytes(32).toString("hex");
    await hosted.provision(id, shard, token);
    return {id, token};
  }));
  const live = liveAdmission({gateway: 3, pending: 1, library: 2});
  const origin = await gateway(undefined, live);
  const notePath = "/notes/" + randomUUID();
  function dial(library, path) {
    const socket = new WebSocket(origin.replace("http:", "ws:") + "/v1/libraries/" + library.id + path,
      {handshakeTimeout: 4000});
    sockets.push(socket);
    return socket;
  }
  async function connect(library, path) {
    const socket = dial(library, path);
    const closed = once(socket, "close");
    const frames = on(socket, "message", {close: ["close"], signal: AbortSignal.timeout(10000)});
    await once(socket, "open");
    return {
      socket, closed,
      auth: (token = library.token) => socket.send(JSON.stringify({type: "auth", token})),
      async frame() {
        const {value} = await frames.next();
        return JSON.parse(value[0].toString());
      }
    };
  }
  async function blocked(library, path) {
    const socket = dial(library, path);
    const [, response] = await once(socket, "unexpected-response");
    assert.equal(response.statusCode, 429);
    assert.equal(response.headers["retry-after"], "1");
    response.resume();
    socket.on("error", () => {});
    socket.terminate();
  }
  async function active(open, pending) {
    for (let i = 0; i < 50; i++) {
      const state = live.snapshot();
      if (state.open === open && state.pending === pending) return;
      await delay(20);
    }
    assert.fail("Live connection totals did not settle");
  }

  const events = await connect(busy, "/events");
  await blocked(neighbor, notePath);
  events.auth();
  assert.equal((await events.frame()).type, "ready");
  const notes = await connect(busy, notePath);
  notes.auth();
  assert.equal((await notes.frame()).revision, 0);
  const unauthorized = await connect(busy, "/events");
  unauthorized.auth(neighbor.token);
  assert.equal((await unauthorized.closed)[0], 1008);
  await active(2, 0);
  const overflow = await connect(busy, "/events");
  overflow.auth();
  assert.equal((await overflow.closed)[0], 1013);
  await active(2, 0);

  const other = await connect(neighbor, "/events");
  other.auth();
  assert.equal((await other.frame()).cursor, "0");
  await blocked(distant, "/events");
  async function write(library, title) {
    const response = await request(origin, library.id, "/items/" + randomUUID(), {method: "PUT", token: library.token,
      body: {baseRevision: 0, data: {type: "book", title}}});
    assert.equal(response.status, 200);
    return response.json();
  }
  const busyReceipt = await write(busy, "Reference in the busy library");
  const neighborReceipt = await write(neighbor, "Reference in the neighboring library");
  assert.deepEqual((await events.frame()).changes, [busyReceipt]);
  assert.deepEqual((await other.frame()).changes, [neighborReceipt]);
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "Shared note remains editable");
  notes.socket.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")}));
  doc.destroy();
  const updated = [await notes.frame(), await notes.frame()];
  assert.deepEqual(updated.find(frame => frame.type === "ack"), {type: "ack", revision: 1});
  assert.equal(updated.find(frame => frame.type === "snapshot").revision, 1);

  events.socket.close();
  await events.closed;
  await active(2, 0);
  const recovered = await connect(distant, "/events");
  recovered.auth();
  assert.equal((await recovered.frame()).cursor, "0");
  for (const stream of [notes, other, recovered]) stream.socket.close();
  await Promise.all([notes.closed, other.closed, recovered.closed]);
  await active(0, 0);
  assert.deepEqual(live.snapshot().rejected, {gateway: 1, pending: 1, library: 1});
});

test("attachment staging protects isolated libraries and releases upload capacity on completion or abort", requiresShards, async t => {
  const streams = new Set();
  t.after(() => { for (const stream of streams) stream.destroy(); });
  const {hosted, gateway, westFiles} = await hostedFixture(t);
  const [busy, neighbor, distant] = await Promise.all(["west", "west", "east"].map(async shard => {
    const id = randomUUID(), token = randomBytes(32).toString("hex");
    await hosted.provision(id, shard, token);
    return {id, token};
  }));
  const admission = uploadAdmission({library: {count: 2, bytes: 96}, gateway: {count: 3, bytes: 144}});
  const origin = await gateway(admission);
  const path = (library, endpoint) => origin + "/v1/libraries/" + library.id + endpoint;
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const blob = bytes => "/blobs/" + digest(bytes);
  const auth = library => ({authorization: "Bearer " + library.token});
  const putBlob = (library, bytes, chunked = false) => fetch(path(library, blob(bytes)), {method: "PUT",
    headers: auth(library), body: chunked ? Readable.from([bytes]) : bytes, ...(chunked && {duplex: "half"})});
  async function rejected(response, capacity) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "1");
    assert.deepEqual((await response.json()).details, {capacity, retryAfter: 1});
  }
  async function active(count, bytes) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = admission.snapshot();
      if (state.count === count && state.bytes === bytes) return;
      await delay(30);
    }
    assert.fail("The expected uploads did not reserve or release staging capacity");
  }
  function hold(library, data) {
    const stream = streamRequest(path(library, blob(data)), {method: "PUT",
      headers: {...auth(library), "content-length": data.length}});
    streams.add(stream);
    stream.once("close", () => streams.delete(stream));
    const result = Promise.race([once(stream, "response").then(([response]) => response), once(stream, "close").then(() => null)])
      .catch(() => null);
    stream.write(data.subarray(0, 1));
    return {abort: () => stream.destroy(), async finish() {
      stream.end(data.subarray(1));
      const response = await result;
      assert.equal(response?.statusCode, 200);
      for await (const _ of response) { /* Consume the command receipt. */ }
    }};
  }

  const pdf = Buffer.from("%PDF-1.7\nAn attachment within both budgets\n%%EOF\n");
  const {library: busyStore} = await hosted.resolveLibrary(busy.id);
  const capturer = {...busy, token: (await busyStore.members.issue({name: "Browser", role: "capture"})).token};
  const capture = randomUUID(), uploadKey = randomUUID();
  assert.equal((await request(origin, busy.id, "/capture", {method: "POST", key: capture, token: capturer.token,
    body: {title: "Captured before saturation", type: "webpage", URL: "https://example.com/staging"}})).status, 201);
  const attach = (library, endpoint, key) => fetch(path(library, endpoint), {method: "PUT", body: pdf,
    headers: {...auth(library), "idempotency-key": key, "content-type": "application/pdf"}});
  const capturePath = "/capture/" + capture + "/pdf/" + digest(pdf);
  const item = randomUUID(), itemPath = "/items/" + item;
  assert.equal((await request(origin, neighbor.id, itemPath, {method: "PUT", token: neighbor.token,
    body: {baseRevision: 0, data: {type: "book", title: "Another library on the same shard"}}})).status, 200);

  const first = hold(busy, Buffer.alloc(80, 1));
  await active(1, 80);
  await rejected(await putBlob(busy, Buffer.alloc(25, 2)), "library");
  await rejected(await attach(capturer, capturePath, uploadKey), "library");
  assert.equal((await fetch(path(neighbor, itemPath), {headers: auth(neighbor)})).status, 200);
  assert.equal((await attach(neighbor, itemPath + "/pdf/" + digest(pdf), randomUUID())).status, 201);
  await rejected(await putBlob(distant, Buffer.alloc(1, 3), true), "gateway");
  first.abort();
  await active(0, 0);
  assert.ok((await readdir(join(westFiles, busy.id))).every(name => !name.startsWith(".upload-")));

  const retry = await attach(capturer, capturePath, uploadKey);
  assert.equal(retry.status, 201);
  assert.deepEqual(await (await attach(capturer, capturePath, uploadKey)).json(), await retry.json());
  const oversized = Buffer.alloc(97, 5);
  for (const chunked of [false, true]) {
    const response = await putBlob(busy, oversized, chunked);
    assert.equal(response.status, 413);
    assert.equal(response.headers.get("connection"), "close");
    assert.equal((await response.json()).details.maxBytes, 96);
    assert.equal((await fetch(path(busy, blob(oversized)), {headers: auth(busy)})).status, 404);
    await active(0, 0);
  }

  const smallA = hold(busy, Buffer.alloc(8, 6));
  const smallB = hold(busy, Buffer.alloc(8, 7));
  const smallC = hold(neighbor, Buffer.alloc(8, 8));
  await active(3, 24);
  await rejected(await putBlob(busy, Buffer.alloc(1, 4)), "library");
  await rejected(await putBlob(distant, Buffer.alloc(1, 4)), "gateway");
  await smallC.finish();
  assert.equal((await putBlob(distant, Buffer.alloc(1, 4))).status, 200);
  smallA.abort();
  smallB.abort();
  await active(0, 0);
  assert.deepEqual(admission.snapshot().rejected, {library: 3, gateway: 2});
});

test("a hosted operator can retry provisioning when the shard's DNS record is unavailable", async t => {
  const token = randomBytes(32).toString("hex");
  const origin = await runOperator(t, {async provision() {
    throw Object.assign(new Error("getaddrinfo ENOTFOUND internal-shard"), {code: "ENOTFOUND"});
  }}, token);
  const response = await fetch(origin + "/v1/hosted/libraries/" + randomUUID(), {method: "PUT",
    headers: {authorization: "Bearer " + token, "content-type": "application/json"},
    body: JSON.stringify({shard: "east", ownerToken: randomBytes(32).toString("hex")})});
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "1");
  assert.deepEqual(await response.json(), {error: "Hosted database is temporarily unavailable"});
});

test("hosted operators provision and inspect libraries across gateways without adopting existing shard data", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const {hosted, gateway, leftUrl, rightUrl} = await hostedFixture(t, {west, east});
  const publicOrigin = await gateway();
  const secret = () => randomBytes(32).toString("hex");
  const operatorToken = secret(), ownerToken = secret(), pendingToken = secret(), orphanToken = secret();
  const [scope, pending, orphan, alternate] = Array.from({length: 4}, randomUUID);
  const operators = await Promise.all([runOperator(t, hosted, operatorToken), runOperator(t, hosted, operatorToken)]);
  const operator = (endpoint, {token = operatorToken, body, instance = 0} = {}) =>
    fetch(operators[instance] + "/v1/hosted" + endpoint, {
      method: body === undefined ? "GET" : "PUT", body: JSON.stringify(body),
      headers: {authorization: "Bearer " + token, "content-type": "application/json"}
    });
  const library = id => "/libraries/" + id;
  const location = {id: scope, shard: west, region: "europe"};
  const placement = {...location, moveTarget: null, state: "active"};

  assert.deepEqual(await (await fetch(operators[0] + "/ready")).json(), {ready: true});
  assert.throws(() => hostedAdminServer(hosted, "invalid"), /METIS_HOSTED_ADMIN_TOKEN/);
  assert.equal((await operator("/shards", {token: ownerToken})).status, 401);
  assert.deepEqual(await (await operator("/shards")).json(), {shards: [{id: east, region: "asia"}, {id: west, region: "europe"}]});
  assert.equal((await fetch(publicOrigin + "/v1/hosted/shards", {headers: {authorization: "Bearer " + operatorToken}})).status, 401);
  assert.equal((await operator(library(scope))).status, 404);
  assert.equal((await operator(library(scope), {body: {shard: west, ownerToken: operatorToken}})).status, 400);
  assert.equal((await operator(library(scope), {body: {shard: west, ownerToken}, token: ownerToken})).status, 401);
  assert.equal((await operator(library(scope), {body: {shard: west, ownerToken, padding: "x".repeat(1024)}})).status, 413);

  const created = await Promise.all(Array.from({length: 4}, (_, i) => operator(library(scope), {body: {shard: west, ownerToken}, instance: i % 2})));
  for (const response of created) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), location);
  }
  assert.equal((await operator(library(scope), {body: {shard: east, ownerToken}})).status, 409);
  assert.equal((await operator(library(alternate), {body: {shard: west, ownerToken}})).status, 409);
  assert.deepEqual(await (await operator(library(scope), {instance: 1})).json(), placement);
  assert.equal((await request(publicOrigin, scope, "/items", {token: ownerToken})).status, 200);
  assert.equal((await request(publicOrigin, scope, "/items", {token: operatorToken})).status, 401);

  // Simulate interruption after a reservation created its shard row but before it published the placement.
  const directory = database(leftUrl), shard = database(rightUrl);
  try {
    const reservation = randomUUID();
    await directory("metis_library_placements").insert({id: pending, shard: east, state: "provisioning",
      owner_digest: tokenDigest(pendingToken), provision_id: reservation});
    await shard("metis_libraries").insert({id: pending, provision_id: reservation});
    await shard("metis_libraries").insert({id: orphan, cursor: 7});
    assert.deepEqual(await (await operator(library(pending))).json(),
      {id: pending, shard: east, region: "asia", state: "provisioning", moveTarget: null});
    assert.equal((await request(publicOrigin, pending, "/items", {token: pendingToken})).status, 401);
    assert.equal((await operator(library(pending), {body: {shard: east, ownerToken: pendingToken}, instance: 1})).status, 200);
    assert.equal((await request(publicOrigin, pending, "/items", {token: pendingToken})).status, 200);
    assert.equal((await shard("metis_libraries").where({id: pending}).first("provision_id")).provision_id, reservation);

    assert.equal((await operator(library(orphan), {body: {shard: east, ownerToken: orphanToken}})).status, 409);
    assert.equal((await operator(library(orphan))).status, 404);
    assert.equal((await request(publicOrigin, orphan, "/items", {token: orphanToken})).status, 401);
    assert.equal(String((await shard("metis_libraries").where({id: orphan}).first("cursor")).cursor), "7");
    assert.equal((await operator(library(alternate), {body: {shard: east, ownerToken: orphanToken}})).status, 200);
  } finally { await Promise.all([directory.destroy(), shard.destroy()]); }

  await hosted.prepareMove(scope, east);
  assert.deepEqual(await (await operator(library(scope))).json(), {...placement, state: "copying", moveTarget: east});
  assert.equal((await operator(library(scope), {body: {shard: west, ownerToken}})).status, 409);
  await hosted.move(scope, east);
  const ids = [scope, pending, alternate].sort();
  let after = null;
  for (const [i, id] of ids.entries()) {
    const query = new URLSearchParams({shard: east, limit: "1", ...(after && {after})});
    const page = await (await operator("/libraries?" + query)).json();
    assert.deepEqual(page, {placements: [{id, shard: east, region: "asia", state: "active", moveTarget: null}],
      next: i + 1 < ids.length ? id : null});
    after = page.next;
  }
  assert.equal((await operator("/libraries?after=invalid")).status, 400);
  assert.equal((await operator("/libraries?limit=0")).status, 400);
});

test("a cross-engine shard move keeps webhook checkpoints, leases and delivery IDs", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const scope = randomUUID(), token = randomBytes(32).toString("hex");
  const received = [];
  const receiver = createServer(async (req, res) => {
    received.push({id: req.headers["webhook-id"], body: JSON.parse(Buffer.concat(await req.toArray()))});
    res.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const key = "whsec_" + randomBytes(32).toString("base64");
  const url = "http://127.0.0.1:" + receiver.address().port + "/events";
  const targets = webhookTargets({INBOX_KEY: key, METIS_RESEARCH_WEBHOOKS: JSON.stringify([
    {id: "inbox", library: scope, url, secretEnv: "INBOX_KEY"}
  ])});
  const {hosted, gateway, rightUrl, dir} = await hostedFixture(t, {west, east, targets});
  const origin = await gateway();
  await hosted.provision(scope, west, token);
  const {library: source} = await hosted.resolveLibrary(scope);
  const ask = (endpoint, options = {}) => request(origin, scope, endpoint, {token, ...options});
  const makeJob = async () => {
    const {id} = await source.jobs.submit(randomUUID(), {mode: "discover", question: "Scoped research topic"});
    const claim = await source.jobs.claim({canDiscover: true});
    assert.equal(claim.id, id);
    assert.equal(await source.jobs.finish(claim, {}), true);
    return id;
  };
  const status = async () => (await (await ask("/webhooks")).json()).webhooks[0];
  async function waitForDelivery(count) {
    for (let attempt = 0; attempt < 180; attempt++) {
      if (received.length >= count && (await status()).pendingCursor === null) return;
      await delay(30);
    }
    assert.fail("Webhook did not settle");
  }
  let worker;
  try {
    assert.equal((await ask("/webhooks/inbox", {method: "PUT", body: {enabled: true}})).status, 200);
    const first = await makeJob();
    worker = startWebhookWorker(hosted.webhookQueues(targets, [west]), targets);
    await waitForDelivery(1);
    await worker.close();
    assert.equal(received[0].body.data.jobId, first);

    await hosted.prepareMove(scope, east);
    const second = await makeJob();
    const [oldQueue] = hosted.webhookQueues(targets, [west]);
    const leased = await oldQueue.claim();
    assert.equal(leased.delivery.body.data.jobId, second);
    await hosted.move(scope, east);
    await assert.rejects(leased.store.finish(leased.delivery, {ok: true, status: 204}), error => error.status === 503);
    assert.equal((await status()).pendingCursor, leased.delivery.cursor);
    const [newQueue] = hosted.webhookQueues(targets, [east]);
    assert.equal(await newQueue.claim(), null);
    const eastDb = database(rightUrl);
    try { await eastDb("metis_webhook_subscriptions").where({library: scope, id: "inbox"}).update({lease_until: 0}); }
    finally { await eastDb.destroy(); }
    worker = startWebhookWorker(hosted.webhookQueues(targets, [west, east]), targets);
    await waitForDelivery(2);
    assert.deepEqual(received.map(event => event.body.data.jobId), [first, second]);
    assert.equal(received[1].id, leased.delivery.id);
    await worker.close();

    const archive = join(dir, "webhook-archive");
    await hosted.backup(scope, archive);
    const snapshot = await readFile(join(archive, "records.ndjson"), "utf8");
    assert.ok(snapshot.includes('"webhook_subscriptions"'));
    assert.ok(!snapshot.includes(url) && !snapshot.includes(key));
  } finally {
    await worker?.close();
    await new Promise(resolve => receiver.close(resolve));
  }
});

test("research attempts share a tenant budget across workers and keep it through a live shard move", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const requested = [], lookups = [];
  const requestInFlight = Promise.withResolvers(), releaseReply = Promise.withResolvers();
  const inference = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {question} = JSON.parse(JSON.parse(Buffer.concat(chunks)).messages[1].content);
    requested.push(question);
    if (question === "Restrict external discovery") {
      requestInFlight.resolve();
      await releaseReply.promise;
    }
    // A provider failure may still be billable.
    if (requested.length === 1) { res.writeHead(503, {"retry-after": "3"}).end(); return; }
    res.end(JSON.stringify({choices: [{message: {content: '{"queries":["survey methods"]}'}}]}));
  });
  inference.listen(0, "127.0.0.1");
  await once(inference, "listening");
  const provider = {model: "usage-fixture", url: new URL("http://127.0.0.1:" + inference.address().port)};
  const discover = async params => {
    lookups.push(params.get("q"));
    return {results: []};
  };
  const dailyRequests = 2;
  const {hosted, gateway, rightUrl} = await hostedFixture(t, {west, east, provider, discover, dailyRequests, researchConcurrency: 2});
  const second = await gateway(), first = await gateway();
  const [scope, neighbor] = Array.from({length: 2}, randomUUID);
  const token = randomBytes(32).toString("hex"), other = randomBytes(32).toString("hex");
  await hosted.provision(scope, west, token);
  await hosted.provision(neighbor, west, other);
  const {library} = await hosted.resolveLibrary(scope);
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const send = (path, options, origin = first) => request(origin, scope, path, {token, ...options});
  const workers = [];
  t.after(async () => {
    releaseReply.resolve();
    await Promise.all(workers.map(worker => worker.close()));
    await new Promise(resolve => inference.close(resolve));
  });

  // Start a snapshot before any quota or policy changes exist on the source.
  await hosted.prepareMove(scope, east);
  const settings = {method: "PUT", key: randomUUID(), body: {inference: "local", externalDiscovery: true, dailyRequests: 7}};
  assert.equal((await send("/research/policy", {...settings, token: editor.token})).status, 403);
  const policy = await (await send("/research/policy", settings)).json();
  assert.equal(policy.kind, "research-policy");
  assert.deepEqual(await (await send("/research/policy", settings, second)).json(), policy);
  assert.equal((await send("/research/policy", {...settings, body: {...settings.body, dailyRequests: -1}})).status, 400);
  const initial = await (await send("/research/policy", {token: reader.token}, second)).json();
  assert.equal(initial.usage.limit, dailyRequests);
  const jobs = await Promise.all([1, 2, 3].map(async n => {
    const options = {method: "POST", key: randomUUID(), token: editor.token, body: {mode: "discover", question: "Survey " + n}};
    assert.equal((await send("/jobs", options, n % 2 ? first : second)).status, 202);
    return options;
  }));
  for (const shard of [west, west]) workers.push(startHostedWorker(hosted.researchQueues([shard]), {concurrency: 1, provider, discover, dailyRequests}));
  async function settle(key) {
    for (let trial = 0; trial < 160; trial++) {
      const job = await (await send("/jobs/" + key)).json();
      if (["succeeded", "failed"].includes(job.state)) return job;
      await delay(50);
    }
    assert.fail("Research did not complete");
  }
  const completed = await Promise.all(jobs.map(options => settle(options.key)));
  assert.equal(requested.length, 2);
  assert.notEqual(requested[0], requested[1]);
  const blocked = completed.find(job => job.input.question === requested[0]);
  assert.ok(blocked);
  assert.equal(blocked.attempts, 2);
  assert.match(blocked.error, /daily inference request limit/);
  const states = (await library.changes("0")).filter(change => change.kind === "research-job" && change.id === blocked.id)
    .map(change => change.state);
  assert.deepEqual(states, ["queued", "running", "queued", "running", "failed"]);
  const limited = await send("/jobs/" + blocked.id + "/retry", {method: "POST"}, second);
  assert.equal(limited.status, 429);
  const {details} = await limited.json();
  assert.equal(details.attempts, dailyRequests);
  assert.equal(Number(limited.headers.get("retry-after")), details.retryAfter);
  assert.equal((await send("/jobs", jobs[0])).status, 202);
  assert.equal((await send("/jobs", {...jobs[0], key: randomUUID()})).status, 429);
  const unrelated = await (await request(first, neighbor, "/research/policy", {token: other})).json();
  assert.equal(unrelated.usage.attempts, 0);

  await hosted.move(scope, east);
  const moved = await (await send("/research/policy", {}, second)).json();
  assert.deepEqual(moved.policy, settings.body);
  assert.equal(moved.usage.attempts, dailyRequests);
  assert.equal((await send("/jobs/" + blocked.id + "/retry", {method: "POST"})).status, 429);
  const eastDb = database(rightUrl);
  try { await eastDb("metis_research_controls").where({library: scope}).decrement("epoch_day", 1); }
  finally { await eastDb.destroy(); }
  workers.push(startHostedWorker(hosted.researchQueues([east]), {provider, discover, dailyRequests}));
  assert.equal((await send("/jobs/" + blocked.id + "/retry", {method: "POST"})).status, 200);
  assert.equal((await settle(blocked.id)).state, "succeeded");
  assert.equal((await (await send("/research/policy")).json()).usage.attempts, 1);

  const inFlight = {method: "POST", key: randomUUID(), body: {mode: "discover", question: "Restrict external discovery"}};
  assert.equal((await send("/jobs", inFlight)).status, 202);
  await requestInFlight.promise;
  const priorLookups = lookups.length;
  assert.equal((await send("/research/policy", {...settings, key: randomUUID(), body: {...settings.body, externalDiscovery: false}})).status, 200);
  releaseReply.resolve();
  assert.match((await settle(inFlight.key)).error, /External discovery is disabled/);
  assert.equal(lookups.length, priorLookups);

  assert.equal((await send("/research/policy", {...settings, key: randomUUID(),
    body: {inference: "disabled", dailyRequests: 0, externalDiscovery: false}})).status, 200);
  assert.equal((await send("/discovery?q=surveys")).status, 403);
  assert.deepEqual((await (await send("/research/capabilities")).json()).modes, ["extract"]);
  assert.equal((await send("/jobs", {...jobs[0], key: randomUUID()})).status, 403);
  assert.equal(requested.length, 4);
});

async function takeResearch(queue, capabilities) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const job = await queue.claim(capabilities);
    if (job) return job;
  }
  assert.fail("Expected a job on " + queue.id);
}

test("pooled and dedicated workers share research slots and cannot revive expired leases", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const {hosted, replica, leftUrl, rightUrl} = await hostedFixture(t, {west, east, researchConcurrency: 2});
  const {hosted: remote} = await replica();
  const [busy, neighbor] = Array.from({length: 2}, randomUUID);
  for (const id of [busy, neighbor]) await hosted.provision(id, west, randomBytes(32).toString("hex"));
  const {library: local} = await hosted.resolveLibrary(busy);
  const {library: peer} = await remote.resolveLibrary(busy);
  const {library: other} = await hosted.resolveLibrary(neighbor);
  const enqueue = (jobs, question) => jobs.submit(randomUUID(), {mode: "discover", question});
  const submitted = await Promise.all([1, 2, 3, 4].map(number => enqueue(local.jobs, "Queued survey " + number)));
  const capabilities = {canDiscover: true};
  const [westQueue] = hosted.researchQueues([west]);
  const [remoteQueue] = remote.researchQueues([west]);
  const first = await takeResearch(remoteQueue, capabilities);
  const contenders = [first, ...await Promise.all([
    local.jobs.claim(capabilities), peer.jobs.claim(capabilities), westQueue.claim(capabilities)
  ])];
  const leases = contenders.filter(Boolean).map(result => result.claim ?? result);
  assert.equal(leases.length, 2);
  assert.equal(new Set(leases.map(lease => lease.id)).size, 2);
  assert.ok(leases.every(lease => submitted.some(job => job.id === lease.id)));

  const neighborJob = await enqueue(other.jobs, "A second library can still use the shard");
  const unrelated = await takeResearch(remoteQueue, capabilities);
  assert.equal(unrelated.claim.id, neighborJob.id);
  assert.equal(await unrelated.jobs.finish(unrelated.claim, {}), true);
  assert.equal(await westQueue.claim(capabilities), null);

  // A worker with a fast wall clock must still see the other workers' leases as active.
  const wallClock = Date.now;
  Date.now = () => wallClock() + 3_600_000;
  try {
    assert.equal(await peer.jobs.claim(capabilities), null);
    assert.equal(await local.jobs.renew(leases[0]), true);
  } finally { Date.now = wallClock; }
  const sql = database(leftUrl);
  t.after(() => sql.destroy());
  const row = () => sql("metis_jobs").where({library: busy, id: leases[0].id});
  assert.ok(Number((await row().first("lease_until")).lease_until) <= Date.now() + 120_000);
  await row().update({lease_until: 0});
  assert.equal(await local.jobs.renew(leases[0]), false);
  assert.equal(await local.jobs.finish(leases[0], {answer: "Expired worker"}), false);
  const replacement = await takeResearch(remoteQueue, capabilities);
  assert.equal(replacement.claim.id, leases[0].id);
  assert.notEqual(replacement.claim.lease, leases[0].lease);
  assert.equal((await local.jobs.job(replacement.claim.id)).attempts, 2);
  assert.equal(await local.jobs.release(leases[0]), false);
  assert.equal(await peer.jobs.claim(capabilities), null);

  await local.jobs.cancel(leases[1].id);
  assert.equal((await local.jobs.job(leases[1].id)).state, "cancelled");
  assert.equal(await local.jobs.renew(leases[1]), false);
  assert.equal(await peer.jobs.claim(capabilities), null);
  assert.equal(await local.jobs.finish(leases[1], {answer: "Cancelled worker"}), false);
  const next = await peer.jobs.claim(capabilities);
  assert.ok(next?.id && !leases.some(lease => lease.id === next.id));
  await local.jobs.cancel(next.id);
  await local.jobs.retry(next.id);
  assert.equal(await peer.jobs.claim(capabilities), null);
  assert.equal(await peer.jobs.release(next), false);
  const retried = await peer.jobs.claim(capabilities);
  assert.equal(retried.id, next.id);
  assert.notEqual(retried.lease, next.lease);
  assert.equal(await replacement.jobs.finish(replacement.claim, {}), true);
  await peer.jobs.cancel(retried.id);
  assert.equal((await sql("metis_jobs").where({library: busy, id: retried.id}).first("lease")).lease, retried.lease);
  await hosted.move(busy, east);
  const target = database(rightUrl);
  t.after(() => target.destroy());
  const moved = await target("metis_jobs").where({library: busy, id: retried.id}).first("state", "lease", "lease_until");
  assert.equal(moved.state, "cancelled");
  assert.equal(moved.lease, null);
  assert.equal(Number(moved.lease_until), 0);
});

test("shard queues skip locked libraries, rotate between tenants and follow a fenced move", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const {hosted, leftUrl} = await hostedFixture(t, {west, east});
  assert.throws(() => hosted.researchQueues([west, west]), /distinct configured shards/);
  assert.throws(() => hosted.researchQueues(["unknown"]), /distinct configured shards/);
  const [moving, neighbor] = [randomUUID(), randomUUID()].sort();
  for (const library of [moving, neighbor]) await hosted.provision(library, west, randomBytes(32).toString("hex"));
  const enqueue = async (library, question) => {
    const {library: context} = await hosted.resolveLibrary(library);
    return (await context.jobs.submit(randomUUID(), {mode: "discover", question})).id;
  };
  const pending = new Set([await enqueue(moving, "First source"), await enqueue(moving, "Second source")]);
  const neighborFirst = await enqueue(neighbor, "Neighbor source");
  const [westQueue, eastQueue] = hosted.researchQueues([west, east]);
  const capabilities = {canDiscover: true};
  assert.equal(await westQueue.claim({localOnly: true}), null);
  const take = queue => takeResearch(queue, capabilities);
  const westDB = database(leftUrl);
  t.after(() => westDB.destroy());
  await westDB.transaction(async tx => {
    await tx("metis_libraries").where({id: moving}).forUpdate().first("id");
    const other = await take(westQueue);
    assert.equal(other.claim.id, neighborFirst);
    assert.equal(await other.jobs.finish(other.claim, {results: []}), true);
  });
  const neighborSecond = await enqueue(neighbor, "Another source");
  const old = await take(westQueue);
  assert.ok(pending.has(old.claim.id));
  assert.equal(await old.jobs.claim(capabilities), null);
  const other = await take(westQueue);
  assert.equal(other.claim.id, neighborSecond);
  assert.equal(await other.jobs.finish(other.claim, {results: []}), true);

  await westDB("metis_jobs").where({library: moving, id: old.claim.id}).update({lease_until: 0});
  const expired = await take(westQueue);
  assert.equal(expired.claim.id, old.claim.id);
  assert.notEqual(expired.claim.lease, old.claim.lease);
  assert.equal(await old.jobs.finish(old.claim, {results: []}), false);
  await hosted.prepareMove(moving, east);
  assert.equal(await eastQueue.claim(capabilities), null, "A prepared copy must stay ineligible");
  await hosted.move(moving, east);
  assert.equal(await westQueue.claim(capabilities), null, "The old shard must stay fenced");
  assert.equal(await westDB(workerPlacements).where({library: moving}).first(), undefined);
  await assert.rejects(expired.jobs.finish(expired.claim, {results: []}), error => error.status === 503);
  for (let index = 0; index < 2; index++) {
    const recovered = await take(eastQueue);
    assert.ok(pending.delete(recovered.claim.id));
    assert.equal(await recovered.jobs.claim(capabilities), null);
    assert.equal(await recovered.jobs.finish(recovered.claim, {results: []}), true);
  }
  assert.equal(pending.size, 0);
  const {library: destination} = await hosted.resolveLibrary(moving);
  assert.equal((await destination.jobs.job(old.claim.id)).attempts, 3);
});

test("a hosted queue reaches assigned work amid hundreds of unplaced copies after an upgrade", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const {hosted, leftUrl} = await hostedFixture(t, {west, east});
  const scopedId = prefix => prefix + randomUUID().slice(8);
  const scope = scopedId("00000001");
  const copies = Array.from({length: 192}, () => scopedId("00000000"));
  await hosted.provision(scope, west, randomBytes(32).toString("hex"));
  const {library} = await hosted.resolveLibrary(scope);
  const jobs = await Promise.all(["First", "Second"].map(name =>
    library.jobs.submit(randomUUID(), {mode: "discover", question: name + " assigned research"})));
  const remaining = new Set(jobs.map(job => job.id));
  const db = database(leftUrl);
  try {
    await db.transaction(async tx => {
      // Reproduce a library provisioned before the worker index existed.
      await tx(workerPlacements).where({library: scope}).delete();
      await tx("metis_libraries").insert(copies.map(id => ({id})));
      await tx("metis_jobs").insert(copies.map(library => ({library, id: randomUUID(), digest: "0".repeat(64),
        mode: "discover", state: "queued", created_ms: Date.now(), input: JSON.stringify({mode: "discover", question: "Unplaced copy"})})));
      // A stale hint still needs a matching, routable directory placement.
      await tx(workerPlacements).insert({library: copies[0], shard: west});
    });
    await hosted.migrate();
    const [queue] = hosted.researchQueues([west]);
    for (let index = 0; index < jobs.length; index++) {
      const claimed = await queue.claim({canDiscover: true});
      assert.ok(remaining.delete(claimed?.claim.id));
      assert.equal(await claimed.jobs.finish(claimed.claim, {}), true);
    }
    assert.equal(await queue.claim({canDiscover: true}), null);
    assert.equal((await db("metis_jobs").where({library: copies[0]}).first("state")).state, "queued");
  } finally {
    await db.transaction(async tx => {
      await tx("metis_jobs").whereIn("library", copies).delete();
      await tx("metis_libraries").whereIn("id", copies).delete();
    });
    await db.destroy();
  }
});

test("hosted workers share capacity across shards and release jobs on shutdown", requiresShards, async t => {
  const {west, east} = distinctWorkerShards();
  const firstPair = Promise.withResolvers(), releasePair = Promise.withResolvers(), held = Promise.withResolvers();
  const seen = [];
  let shutdownHold = true;
  const inference = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {messages} = JSON.parse(Buffer.concat(chunks));
    const {question} = JSON.parse(messages[1].content);
    seen.push(question);
    if (seen.length === 2) firstPair.resolve();
    if (question === "Release after shutdown" && shutdownHold) { held.resolve(); return; }
    await releasePair.promise;
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({queries: [question]})}}]}));
  });
  inference.listen(0, "127.0.0.1");
  await once(inference, "listening");
  let worker, replacement;
  t.after(async () => {
    releasePair.resolve();
    await worker?.close();
    await replacement?.close();
    inference.closeAllConnections();
    await new Promise(resolve => inference.close(resolve));
  });
  const provider = {url: new URL("http://127.0.0.1:" + inference.address().port), model: "shard-worker-fixture"};
  const discover = async params => ({source: "crossref", results: [{
    data: {type: "article-journal", DOI: "10.5555/pooled", title: params.get("q")},
    evidence: {provider: "Crossref", url: "https://api.crossref.org/works/10.5555%2Fpooled"}
  }]});
  const {hosted, gateway} = await hostedFixture(t, {west, east, provider, discover});
  const origin = await gateway();
  const tenants = await Promise.all([west, east, west].map(async shard => {
    const library = randomUUID(), token = randomBytes(32).toString("hex");
    await hosted.provision(library, shard, token);
    return {library, token};
  }));
  const send = ({library, token}, endpoint, options) => request(origin, library, endpoint, {token, ...options});
  async function submit(tenant, question) {
    const key = randomUUID();
    const response = await send(tenant, "/jobs", {method: "POST", body: {mode: "discover", question}, key});
    assert.equal(response.status, 202);
    return {tenant, key, question};
  }
  async function finished({tenant, key, question}) {
    for (let i = 0; i < 100; i++) {
      const {state, result, error, attempts} = await (await send(tenant, "/jobs/" + key)).json();
      assert.notEqual(state, "failed", error);
      if (state === "succeeded") {
        assert.equal(result.results[0].data.title, question);
        return attempts;
      }
      await delay(100);
    }
    assert.fail("Job did not finish: " + question);
  }
  const jobs = await Promise.all(tenants.map((tenant, i) => submit(tenant, "Research question " + i)));
  let unavailable = 0;
  const failing = {id: "unreachable", async claim() { unavailable++; throw new Error("Unavailable shard"); }};
  worker = startHostedWorker([failing, ...hosted.researchQueues([west, east])], {provider, discover, concurrency: 2});
  try {
    await Promise.race([firstPair.promise, delay(10000, null, {ref: false}).then(() => assert.fail("Expected two active jobs"))]);
    await delay(250);
    assert.equal(seen.length, 2, "Provider concurrency exceeded the configured limit");
    assert.ok(unavailable, "The separate unavailable shard was exercised");
  } finally { releasePair.resolve(); }
  assert.deepEqual(await Promise.all(jobs.map(finished)), [1, 1, 1]);
  const handingOff = await submit(tenants[1], "Release after shutdown");
  await Promise.race([held.promise, delay(10000, null, {ref: false}).then(() => assert.fail("Expected a running job"))]);
  await worker.close();
  const job = await (await send(handingOff.tenant, "/jobs/" + handingOff.key)).json();
  assert.equal(job.state, "queued");
  assert.equal(job.attempts, 1);
  shutdownHold = false;
  replacement = startHostedWorker(hosted.researchQueues([east]), {provider, discover, concurrency: 1});
  assert.equal(await finished(handingOff), 2);
});

test("one gateway routes isolated tenants to independent SQL and blob shards", requiresShards, async t => {
  const {hosted, gateway, sockets, leftUrl, rightUrl, westFiles} = await hostedFixture(t);
  const west = randomUUID(), east = randomUUID(), pending = randomUUID(), item = randomUUID(), note = randomUUID();
  const credentials = new Map([[west, randomBytes(32).toString("hex")], [east, randomBytes(32).toString("hex")],
    [pending, randomBytes(32).toString("hex")]]);
  const owner = id => credentials.get(id);
  assert.deepEqual(await hosted.provision(west, "west", owner(west)), {id: west, shard: "west", region: "europe"});
  await hosted.provision(east, "east", owner(east));
  await Promise.all([hosted.provision(east, "east", owner(east)), hosted.provision(east, "east", owner(east))]);
  await assert.rejects(hosted.provision(east, "west", owner(east)), /different placement/);
  await assert.rejects(hosted.provision(randomUUID(), "west", owner(east)), /different placement/);
  await assert.rejects(hosted.provision(randomUUID(), "unconfigured", owner(west)), /Unknown destination/);
  const competingToken = randomBytes(32).toString("hex");
  const competingIds = [randomUUID(), randomUUID()];
  const competing = await Promise.allSettled(competingIds.map(id => hosted.provision(id, "west", competingToken)));
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  const rejected = competing.findIndex(result => result.status === "rejected");
  assert.match(competing[rejected].reason.message, /different placement/);
  assert.equal(await hosted.resolveLibrary(competingIds[rejected]), null);

  // Simulate a process dying after reserving an ID and before creating the row
  // on its shard. A gateway cannot open it until provisioning is completed.
  const directory = database(leftUrl);
  try {
    await directory("metis_library_placements").insert({id: pending, shard: "east",
      owner_digest: tokenDigest(owner(pending)), state: "provisioning"});
  } finally { await directory.destroy(); }
  assert.equal(await hosted.resolveLibrary(pending), null);

  const primary = await gateway(), replica = await gateway();
  const send = (origin, library, endpoint, options) => request(origin, library, endpoint, {token: owner(library), ...options});
  assert.equal((await fetch(primary + "/ready")).status, 200);
  assert.equal((await send(primary, pending, "/items")).status, 401);
  assert.deepEqual(await hosted.provision(pending, "east", owner(pending)), {id: pending, shard: "east", region: "asia"});
  assert.equal((await send(primary, pending, "/items")).status, 200);
  assert.equal((await send(primary, east, "/items", {token: owner(west)})).status, 401);
  assert.equal((await send(primary, randomUUID(), "/items", {token: owner(west)})).status, 401);

  const key = randomUUID();
  for (const [library, title] of [[west, "Western catalogue"], [east, "Eastern catalogue"]]) {
    assert.equal((await send(primary, library, "/items/" + item, {method: "PUT", key,
      body: {baseRevision: 0, data: {type: "book", title}}})).status, 200);
    assert.equal((await (await send(replica, library, "/items/" + item)).json()).data.title, title);
  }
  for (const [url, local, remote] of [[leftUrl, west, east], [rightUrl, east, west]]) {
    const db = database(url);
    try {
      assert.ok(await db("metis_items").where({library: local, id: item}).first("id"));
      assert.equal(await db("metis_items").where({library: remote, id: item}).first("id"), undefined);
    } finally { await db.destroy(); }
  }

  async function events(origin, library, token) {
    const socket = new WebSocket(origin.replace("http:", "ws:") + "/v1/libraries/" + library + "/events");
    sockets.push(socket);
    await once(socket, "open");
    return {socket, token};
  }
  const feed = await events(replica, east, owner(east));
  const frames = [];
  feed.socket.on("message", data => frames.push(JSON.parse(data.toString())));
  feed.socket.send(JSON.stringify({type: "auth", token: feed.token, after: "0"}));
  while (frames.length < 2) await once(feed.socket, "message");
  assert.deepEqual(frames[1], {type: "changes", cursor: "1", changes: [{id: item, revision: 1, cursor: "1"}]});
  feed.socket.terminate();
  const crossFeed = await events(primary, east, owner(west));
  const refusedFeed = once(crossFeed.socket, "close");
  crossFeed.socket.send(JSON.stringify({type: "auth", token: crossFeed.token}));
  assert.equal((await refusedFeed)[0], 1008);
  const content = Buffer.from("western attachment");
  const hash = createHash("sha256").update(content).digest("hex");
  assert.equal((await send(primary, west, "/blobs/" + hash, {method: "PUT", body: content})).status, 200);
  assert.equal((await send(primary, east, "/blobs/" + hash)).status, 404);
  assert.deepEqual(await readFile(join(westFiles, west, hash)), content);
  assert.equal(await (await send(replica, west, "/blobs/" + hash)).text(), content.toString());

  const {token: editor} = await (await send(primary, west, "/members", {method: "POST",
    body: {name: "Western editor", role: "editor"}})).json();
  assert.equal((await send(replica, east, "/items", {token: editor})).status, 401);
  async function connect(origin, library, token) {
    const url = origin.replace("http:", "ws:") + "/v1/libraries/" + library + "/notes/" + note;
    const socket = new WebSocket(url);
    sockets.push(socket);
    await once(socket, "open");
    return {socket, auth() { socket.send(JSON.stringify({type: "auth", token})); }};
  }
  const wrong = await connect(primary, east, editor);
  const closed = once(wrong.socket, "close");
  wrong.auth();
  assert.equal((await closed)[0], 1008);

  async function connectNote(origin, library, token) {
    const client = await connect(origin, library, token);
    const initial = once(client.socket, "message");
    client.auth();
    assert.equal(JSON.parse((await initial)[0].toString()).revision, 0);
    return client.socket;
  }
  const westWriter = await connectNote(primary, west, editor);
  const westPeer = await connectNote(replica, west, owner(west));
  const eastPeer = await connectNote(primary, east, owner(east));
  const observed = [];
  eastPeer.on("message", data => observed.push(JSON.parse(data.toString())));
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "Western collaboration only");
  const broadcast = once(westPeer, "message");
  westWriter.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")}));
  const frame = JSON.parse((await broadcast)[0].toString());
  const received = new Y.Doc();
  Y.applyUpdate(received, Buffer.from(frame.snapshot, "base64"));
  assert.equal(received.getText("body").toString(), "Western collaboration only");
  assert.deepEqual(observed, []);
  assert.equal((await (await hosted.resolveLibrary(east)).library.note(note)).revision, 0);
  assert.equal((await (await hosted.resolveLibrary(west)).library.note(note)).revision, 1);
});

test("an interrupted legacy shard move resumes and fences stale connections", requiresShards, async t => {
  const {hosted, gateway, sockets, leftUrl, rightUrl, westFiles, eastFiles, dir} = await hostedFixture(t);
  const [id, other, item, note, job, key] = Array.from({length: 6}, randomUUID);
  const owner = randomBytes(32).toString("hex"), otherOwner = randomBytes(32).toString("hex");
  await hosted.provision(id, "west", owner);
  await hosted.provision(other, "east", otherOwner);
  const primary = await gateway(), replica = await gateway();
  const old = (await hosted.resolveLibrary(id)).library;
  const editor = await old.members.issue({name: "Editor", role: "editor"});
  const revoked = await old.members.issue({name: "Former reader", role: "reader"});
  await old.members.revoke(revoked.id);
  const send = (origin, endpoint, options) => request(origin, id, endpoint, {token: editor.token, ...options});
  const bytes = Buffer.from("Attachment recovered from the source volume");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const create = {data: {title: "Before the move", type: "book", attachments: [{sha256: digest}], tags: ["Migration"]},
    baseRevision: 0};
  assert.deepEqual(await (await send(primary, "/items/" + item, {method: "PUT", body: create, key})).json(),
    {id: item, revision: 1, cursor: "1"});
  const input = {mode: "summarise", sources: [{itemId: item, sha256: digest}]};
  await old.jobs.submit(job, input);
  const running = await old.jobs.claim();
  assert.equal(running.id, job);
  const preMoveCursor = await old.changeCursor();

  async function socketAt(origin, endpoint, auth) {
    const socket = new WebSocket(origin.replace("http:", "ws:") + "/v1/libraries/" + id + endpoint);
    sockets.push(socket);
    await once(socket, "open");
    socket.send(JSON.stringify({type: "auth", token: editor.token, ...auth}));
    return socket;
  }
  async function frame(socket) {
    const [message] = await once(socket, "message");
    return JSON.parse(message.toString());
  }
  const notes = await socketAt(primary, "/notes/" + note);
  assert.equal((await frame(notes)).revision, 0);
  const doc = new Y.Doc();
  const body = doc.getText("body");
  body.insert(0, "Acknowledged before the fence");
  const update = () => JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")});
  notes.send(update());
  assert.deepEqual(await frame(notes), {type: "ack", revision: 1});
  const events = await socketAt(replica, "/events", {after: preMoveCursor});
  assert.deepEqual(await frame(events), {type: "ready", cursor: preMoveCursor});
  const closed = Promise.all([once(notes, "close"), once(events, "close")]);

  // A move reserved by the previous version has already entered maintenance.
  const control = database(leftUrl);
  t.after(() => control.destroy());
  const moveId = randomUUID();
  await control("metis_library_placements").where({id}).update({state: "moving", move_id: moveId, move_target: "east"});
  await assert.rejects(hosted.move(id, "east"), /Referenced attachment is missing/);
  assert.deepEqual((await closed).map(([code]) => code), [1012, 1012]);
  const waiting = await socketAt(primary, "/notes/" + note);
  assert.equal((await once(waiting, "close"))[0], 1012);
  assert.equal((await send(primary, "/items/" + item)).status, 503);
  assert.equal((await request(primary, other, "/items", {token: otherOwner})).status, 200);
  assert.equal((await fetch(replica + "/ready")).status, 200);
  const rejectWrite = {status: 503};
  await assert.rejects(old.patch(item, randomUUID(), 1, {title: "Stale source write"}), rejectWrite);
  await assert.rejects(old.mergeNote(note, Buffer.from(Y.encodeStateAsUpdate(doc))), rejectWrite);
  await assert.rejects(old.members.issue({role: "reader", name: "Stale invite"}), rejectWrite);
  await assert.rejects(old.members.revoke(editor.id), rejectWrite);
  await assert.rejects(old.jobs.submit(randomUUID(), input), rejectWrite);
  await assert.rejects(old.jobs.claim(), rejectWrite);
  await assert.rejects(old.jobs.renew(running), rejectWrite);
  await assert.rejects(old.jobs.finish(running, {answer: "Stale result"}), rejectWrite);
  await assert.rejects(old.publishBlob(undefined, () => assert.fail("stale upload reached file storage")), rejectWrite);

  // Simulate a process exiting after the restore commits and before it can
  // publish the new placement. Use the same durable operation identifier.
  await mkdir(join(westFiles, id), {recursive: true});
  await writeFile(join(westFiles, id, digest), bytes);
  const archive = join(dir, "archive");
  await backup(leftUrl, id, westFiles, archive);
  await restore(rightUrl, id, eastFiles, archive, {moveId});
  await assert.rejects(restore(leftUrl, id, westFiles, archive), rejectWrite);
  const placement = {id, shard: "east", region: "asia"};
  assert.deepEqual(await Promise.all([hosted.move(id, "east"), hosted.move(id, "east")]), [placement, placement]);
  await assert.rejects(hosted.move(id, "west"), /Destination already contains/);
  assert.equal((await send(replica, "/items/" + item, {token: revoked.token})).status, 401);
  assert.equal((await send(replica, "/items/" + item, {token: owner})).status, 200);
  assert.deepEqual(Buffer.from(await (await send(replica, "/blobs/" + digest)).arrayBuffer()), bytes);
  assert.deepEqual(await (await send(replica, "/items/" + item, {method: "PUT", body: create, key})).json(),
    {id: item, revision: 1, cursor: "1"});

  const current = (await hosted.resolveLibrary(id)).library;
  assert.equal((await current.jobs.job(job)).state, "queued");
  const reclaimed = await current.jobs.claim();
  assert.equal(reclaimed.id, job);
  assert.notEqual(reclaimed.lease, running.lease);
  assert.equal(await current.jobs.finish(running, {answer: "Expired lease"}), false);
  assert.equal(await current.jobs.finish(reclaimed, {answer: "Current result"}), true);
  assert.deepEqual((await current.tags()).tags, ["Migration"]);
  const resumedNotes = await socketAt(replica, "/notes/" + note);
  const initial = await frame(resumedNotes);
  const restoredNote = new Y.Doc();
  Y.applyUpdate(restoredNote, Buffer.from(initial.snapshot, "base64"));
  assert.equal(restoredNote.getText("body").toString(), body.toString());
  body.insert(body.length, " and continued after it");
  resumedNotes.send(update());
  assert.deepEqual(await frame(resumedNotes), {type: "ack", revision: 2});
  assert.equal((await old.note(note)).revision, 1);

  assert.deepEqual((await current.changes("1")).map(({id, kind, state}) => ({id, kind, state})),
    ["queued", "running", "running", "succeeded"].map(state => ({id: job, kind: "research-job", state})));
  const resumedCursor = await current.changeCursor();
  const resumedEvents = await socketAt(primary, "/events", {after: resumedCursor});
  assert.deepEqual(await frame(resumedEvents), {type: "ready", cursor: resumedCursor});
  const received = frame(resumedEvents);
  assert.equal((await send(replica, "/items/" + item, {method: "PATCH",
    body: {baseRevision: 1, fields: {title: "After the move"}}})).status, 200);
  const nextCursor = String(BigInt(resumedCursor) + 1n);
  assert.deepEqual(await received, {type: "changes", cursor: nextCursor, changes: [{id: item, revision: 2, cursor: nextCursor}]});
  assert.equal(await old.changeCursor(), preMoveCursor);

  // Also execute an uninterrupted move with both copy and activation under
  // the command, in the opposite direction.
  const otherItem = randomUUID();
  await (await hosted.resolveLibrary(other)).library.put(otherItem, randomUUID(), 0, {title: "Other library", type: "book"});
  const batch = Array.from({length: 12}, (_, index) => ({
    id: randomUUID(), key: randomUUID(), body: {baseRevision: 0, data: {title: "Concurrent reference " + index, type: "book"}}
  }));
  const submit = ({id, key, body}) => request(primary, other, "/items/" + id, {method: "PUT", token: otherOwner, key, body});
  const inFlight = Promise.all(batch.map(submit));
  const [responses, completed] = await Promise.all([inFlight, hosted.move(other, "west")]);
  assert.deepEqual(completed, {id: other, shard: "west", region: "europe"});
  const moved = (await hosted.resolveLibrary(other)).library;
  assert.equal((await moved.get(otherItem)).data.title, "Other library");
  for (let i = 0; i < responses.length; i++) {
    const response = responses[i], attempt = batch[i];
    assert.ok([200, 503].includes(response.status), "Concurrent write status " + response.status);
    if (response.ok) assert.equal((await moved.get(attempt.id)).data.title, attempt.body.data.title);
    const retry = await submit(attempt);
    assert.equal(retry.status, 200);
    if (response.ok) assert.deepEqual(await retry.json(), await response.json());
  }
  assert.equal(await moved.changeCursor(), String(batch.length + 1));

  const legacy = randomUUID(), issuer = "https://institution.example/oidc";
  await hosted.provision(legacy, "west", randomBytes(32).toString("hex"));
  const {library: legacySource} = await hosted.resolveLibrary(legacy);
  const institutional = await legacySource.members.issue({name: "Library reader", role: "reader", subject: "legacy-reader"}, issuer);
  const session = await legacySource.members.openInstitution(issuer, "legacy-reader", Date.now() + 60_000);
  await control("metis_library_placements").where({id: legacy}).update({state: "moving", move_id: randomUUID(), move_target: "east"});
  await hosted.move(legacy, "east");
  const {library: legacyDestination} = await hosted.resolveLibrary(legacy);
  assert.equal((await legacyDestination.members.authenticateSession(tokenDigest(session.token), issuer))?.id, institutional.id);
});

test("online shard moves serve writes during snapshot and replay, then verify the fenced tail", requiresShards, async t => {
  const {hosted, gateway, leftUrl, rightUrl, westFiles, eastFiles} = await hostedFixture(t);
  const [id, item, collection, replacement, annotation, note, job] = Array.from({length: 7}, randomUUID);
  const owner = randomBytes(32).toString("hex");
  await hosted.provision(id, "west", owner);
  const origin = await gateway();
  const source = (await hosted.resolveLibrary(id)).library;
  const control = database(leftUrl), destination = database(rightUrl);
  t.after(() => Promise.all([control.destroy(), destination.destroy()]));
  const placement = () => control("metis_library_placements").where({id}).first();
  const staged = () => destination("metis_libraries").where({id}).first();
  const send = (endpoint, options) => request(origin, id, endpoint, {token: owner, ...options});
  const digestOf = bytes => createHash("sha256").update(bytes).digest("hex");
  const baselineBytes = Buffer.from("present in the baseline");
  const baselineDigest = digestOf(baselineBytes);
  const upload = (digest, bytes) => send("/blobs/" + digest, {method: "PUT", body: bytes});

  await source.put(item, randomUUID(), 0, {type: "book", title: "Online move", ISBN: "9780306406157", publisher: "Historic Archive",
    attachments: [{sha256: baselineDigest}]});
  const baselineAlias = randomUUID();
  await source.importReferencePackage(randomUUID(), digestOf("package before snapshot"),
    {id: baselineAlias, type: "book", title: "Original source", ISBN: "9780306406157"}, []);
  await source.collections.put(collection, randomUUID(), {name: "Old location", baseRevision: 0});
  await source.collections.membership(collection, item, randomUUID(), true);
  const revoked = await source.members.issue({role: "reader", name: "Revoke during the move"});
  assert.equal((await send("/items/" + item, {token: revoked.token})).status, 200);

  // Failure while taking the baseline leaves the source available, including
  // for the upload that repairs the missing managed file.
  await assert.rejects(hosted.prepareMove(id, "east"), /Referenced attachment is missing/);
  assert.equal((await placement()).state, "copying");
  assert.equal(await staged(), undefined);
  assert.equal((await upload(baselineDigest, baselineBytes)).status, 200);
  assert.equal((await hosted.prepareMove(id, "east")).state, "copying");
  const firstCheckpoint = BigInt((await staged()).move_replayed);
  assert.equal((await placement()).shard, "west");
  assert.equal((await send("/items/" + item)).status, 200);

  // Insert more than one journal batch after the snapshot. Put the missing
  // file in the second batch so retry has a committed checkpoint to reuse.
  let revision = 1;
  for (let n = 0; n < 50; n++) {
    const patch = await source.patch(item, randomUUID(), revision, {title: "Online edit " + n});
    revision = patch.revision;
  }
  const liveBytes = Buffer.from("linked after the baseline");
  const liveDigest = digestOf(liveBytes);
  await source.put(randomUUID(), randomUUID(), 0, {title: "Pending attachment", type: "book", attachments: [{sha256: liveDigest}]});
  await assert.rejects(hosted.prepareMove(id, "east"), {status: 404});
  const checkpointAfterFailure = BigInt((await staged()).move_replayed);
  assert.ok(checkpointAfterFailure > firstCheckpoint);
  assert.equal((await placement()).state, "copying");
  assert.equal((await upload(liveDigest, liveBytes)).status, 200);
  const destinationFile = join(eastFiles, id, liveDigest);
  await mkdir(join(eastFiles, id), {recursive: true});
  await writeFile(destinationFile, Buffer.alloc(liveBytes.length));
  await assert.rejects(hosted.prepareMove(id, "east"), {status: 409});
  assert.equal(BigInt((await staged()).move_replayed), checkpointAfterFailure);
  assert.equal((await placement()).shard, "west");
  assert.deepEqual(Buffer.from(await (await send("/blobs/" + liveDigest)).arrayBuffer()), liveBytes);
  await unlink(destinationFile);
  await source.patch(item, randomUUID(), revision++, {tags: ["Moved live"], DOI: "10.1000/online-move",
    attachments: [{sha256: liveDigest}]});

  await source.collections.membership(collection, item, randomUUID(), false);
  await source.collections.remove(collection, randomUUID(), {baseRevision: 1});
  await source.collections.put(replacement, randomUUID(), {name: "Live location", baseRevision: 0});
  await source.collections.membership(replacement, item, randomUUID(), true);
  await source.collections.membership(replacement, item, randomUUID(), false);
  await source.collections.membership(replacement, item, randomUUID(), true);
  await source.annotations.write(item, annotation, randomUUID(), {baseRevision: 0, kind: "page-note", page: 1,
    comment: "After the snapshot", attachment: liveDigest});
  await source.members.revoke(revoked.id);
  const editor = await source.members.issue({role: "editor", name: "Joined while copying"});
  const issuer = "https://institution.example/oidc";
  const institution = await source.members.issue({role: "editor", name: "Institutional researcher", subject: "moved-account"}, issuer);
  const beforeSession = await source.members.openInstitution(issuer, "moved-account", Date.now() + 60000);
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "Collaboration during online copy");
  const noteUpdate = Buffer.from(Y.encodeStateAsUpdate(doc));
  await source.mergeNote(note, noteUpdate);
  const agentKey = randomUUID(), agentText = "The agent added a finding during the move.";
  const agentNote = await source.appendNote(item, agentKey, agentText);
  const beforeResearch = await source.changeCursor();
  await source.jobs.submit(job, {mode: "parse", sources: [{itemId: item, sha256: liveDigest}]});
  const lease = await source.jobs.claim();
  await source.jobs.renew(lease);
  const finding = {field: "genre", claim: "Field report", evidence: [{itemId: item, sha256: liveDigest,
    page: 1, start: 0, end: liveBytes.length, quote: liveBytes.toString(), method: "pdf-text"}]};
  await source.jobs.finish(lease, {findings: [finding]});
  const evidenceKey = randomUUID();
  const saveEvidence = () => send("/jobs/" + job + "/annotations", {
    method: "POST", key: evidenceKey, body: {findingIndex: 0, evidenceIndex: 0}
  });
  const evidenceReceipt = await (await saveEvidence()).json();
  assert.equal(evidenceReceipt.created, true);
  assert.equal((await hosted.prepareMove(id, "east")).state, "copying");
  assert.ok(BigInt((await staged()).move_replayed) > checkpointAfterFailure);
  assert.equal((await send("/items/" + item, {token: editor.token})).status, 200);

  const delayedJob = randomUUID();
  await source.jobs.submit(delayedJob, {mode: "discover", question: "Find sources on the history of this region"});
  const discovery = await source.jobs.claim({canDiscover: true});
  assert.equal(discovery.id, delayedJob);
  assert.equal(await source.jobs.retryProvider(discovery, 60_000, "Research provider returned HTTP 429"), true);
  const retryAt = (await source.jobs.job(delayedJob)).retryAt;
  assert.ok(retryAt > Date.now());
  const delayedRetryKey = randomUUID();
  assert.equal((await source.jobs.retry(delayedJob, undefined, undefined, delayedRetryKey)).retryAt, retryAt);

  // Resume from the start of cutover. A request already holding the source
  // context can still commit until the shard lock installs the fence.
  await control("metis_library_placements").where({id}).update({state: "moving"});
  assert.equal((await send("/items/" + item)).status, 503);
  const tailKey = randomUUID(), tail = {title: "Committed just before the fence", ISBN: "9780804429573", publisher: "Gulf Coast Bureau",
    zotero: {origin: randomUUID(), library: 1, key: "MOVELAST"}};
  const receipt = await source.patch(item, tailKey, revision, tail);
  const tailAlias = randomUUID(), earlierAlias = randomUUID(), earlierDoi = "10.1000/before-online-move";
  await source.importReferencePackage(randomUUID(), digestOf("package after snapshot"),
    {id: tailAlias, type: "book", title: "Original binding", ISBN: tail.ISBN}, [], undefined, {
      aliases: [earlierAlias], aliasIdentifiers: [{id: earlierAlias, kind: "doi", value: digestOf(earlierDoi)}]
    });
  const oldPresence = randomUUID();
  await source.presence.set(oldPresence, item, ownerActor);
  assert.deepEqual((await source.presence.list([item])).get(item), [ownerActor]);
  const duplicate = randomUUID();
  await source.put(duplicate, randomUUID(), 0, {type: "book", title: "Older transferred copy"});
  await source.markDuplicate(duplicate, randomUUID(), {baseRevision: 1, target: item, targetRevision: receipt.revision});
  const trashed = await source.setTrash(item, randomUUID(), {baseRevision: receipt.revision, trashed: true});
  const batchKey = randomUUID(), batch = [
    {type: "book", title: "Stratigraphy handbook", publisher: "Regional Geology Society"},
    {type: "report", title: "Stratigraphy field review"}, {id: item, type: "book", title: "An old copy"}
  ];
  const imported = await source.importBibliography(batch, batchKey);
  const parkedBytes = Buffer.from("acknowledged after the snapshot with no item link");
  const parkedDigest = digestOf(parkedBytes);
  const blobs = fileBlobs(westFiles, id);
  await blobs.put(parkedDigest, Readable.from(parkedBytes));
  await blobs.put(parkedDigest, Readable.from(parkedBytes), publish => source.publishBlob(undefined, publish, parkedDigest));
  const fencedFile = join(eastFiles, id, parkedDigest);
  await writeFile(fencedFile, Buffer.alloc(parkedBytes.length));
  await assert.rejects(hosted.move(id, "east"), {status: 409});
  assert.equal((await placement()).state, "moving");
  assert.equal(await source.writable(), false);
  await unlink(fencedFile);
  assert.deepEqual(await hosted.move(id, "east"), {id, shard: "east", region: "asia"});
  const moved = (await hosted.resolveLibrary(id)).library;
  assert.equal(await moved.changeCursor(), imported.cursor);
  assert.equal((await moved.members.authenticateSession(tokenDigest(beforeSession.token), issuer))?.id, institution.id);
  const freshSession = await moved.members.openInstitution(issuer, "moved-account", Date.now() + 60000);
  assert.equal((await moved.members.authenticateSession(tokenDigest(freshSession.token), issuer)).id, institution.id);
  assert.equal((await moved.presence.list([item])).size, 0);
  await moved.presence.set(randomUUID(), item, ownerActor);
  assert.deepEqual((await moved.presence.list([item])).get(item), [ownerActor]);
  assert.deepEqual(await moved.changes(trashed.cursor), [imported]);
  assert.deepEqual(await moved.importBibliography(batch, batchKey), imported);
  assert.deepEqual((await moved.list(null, "stratigraphy", {mode: "metadata"})).items.map(row => row.id).sort(),
    imported.items.filter(row => row.status === "imported").map(row => row.id).sort());
  assert.equal((await moved.get(item)).trashed, true);
  assert.deepEqual(await moved.resolveReferenceLink(baselineAlias), {id: item, matchedBy: "alias"});
  assert.deepEqual(await moved.resolveReferenceLink(tailAlias), {id: item, matchedBy: "alias"});
  assert.deepEqual((await moved.list(null, "", {view: "trash"})).items.map(row => row.id), [item, duplicate].sort());
  await moved.setTrash(item, randomUUID(), {baseRevision: trashed.revision, trashed: false});
  assert.deepEqual(await moved.resolveReferenceLink(randomUUID(), null, null, {doi: earlierDoi}), {id: item, matchedBy: "alias"});
  const recovered = await send("/receipts/" + tailKey, {token: editor.token});
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), receipt);
  const movedLink = await send("/zotero-links?" + new URLSearchParams({url: "zotero://select/library/items/MOVELAST"}), {token: editor.token});
  assert.equal(movedLink.status, 200);
  assert.deepEqual(await movedLink.json(), {library: id, reference: item});
  assert.deepEqual(await moved.patch(item, tailKey, revision, tail), receipt);
  assert.equal((await moved.get(item)).data.title, tail.title);
  const archived = await moved.get(duplicate);
  assert.equal(archived.duplicateOf, item);
  const link = (await moved.citationLinks(new Map([[duplicate, [archived.data]]]))).get(duplicate);
  assert.equal(link.item.id, item);
  assert.equal(link.matchedBy, "duplicate");
  assert.deepEqual((await moved.tags()).tags, ["Moved live"]);
  assert.equal((await moved.capture(randomUUID(), {type: "book", DOI: "10.1000/online-move", title: "Duplicate"})).id, item);
  const previousBook = randomUUID(), updatedBook = randomUUID();
  const books = new Map([
    [previousBook, [{id: previousBook, type: "book", title: "Original", ISBN: "0306406152"}]],
    [updatedBook, [{id: updatedBook, type: "book", title: "Updated", ISBN: "080442957X"}]]
  ]);
  const relinked = await moved.citationLinks(books);
  assert.deepEqual(relinked.get(previousBook), {status: "embedded"});
  assert.equal(relinked.get(updatedBook).item.id, item);
  assert.deepEqual(await destination("metis_item_isbns").where({library: id, item}).pluck("isbn"), ["9780804429573"]);
  assert.deepEqual((await moved.list(null, "historic", {mode: "metadata"})).items, []);
  assert.deepEqual((await moved.list(null, "gulf coast bur", {mode: "metadata"})).items.map(row => row.id), [item]);
  assert.deepEqual(await moved.collections.forItem(item), [replacement]);
  assert.deepEqual((await moved.collections.list()).collections.map(entry => entry.id), [replacement]);
  const {annotations: movedMarks} = await moved.annotations.list(item, {attachment: liveDigest});
  assert.equal(movedMarks.find(mark => mark.id === annotation).comment, "After the snapshot");
  const savedEvidence = movedMarks.find(mark => mark.id === evidenceReceipt.id);
  assert.equal(savedEvidence.researchEvidence.jobId, job);
  assert.equal(savedEvidence.researchEvidence.quote, finding.evidence[0].quote);
  assert.deepEqual(await (await saveEvidence()).json(), evidenceReceipt);
  assert.equal((await moved.note(note)).snapshot, noteUpdate.toString("base64"));
  assert.deepEqual(await moved.appendNote(item, agentKey, agentText), agentNote);
  const agentDoc = new Y.Doc();
  Y.applyUpdate(agentDoc, Buffer.from((await moved.note(item)).snapshot, "base64"));
  assert.equal(agentDoc.getText("body").toString(), agentText);
  agentDoc.destroy();
  assert.deepEqual((await moved.jobs.job(job)).result, {findings: [finding],
    metadataProposals: [{index: 0, itemId: item, field: "genre", value: "Field report"}]});
  const approved = await moved.approveMetadata(item, randomUUID(), {jobId: job, findings: [0],
    baseRevision: (await moved.get(item)).revision});
  assert.deepEqual(approved.metadataApproval, {jobId: job, findings: [0]});
  assert.equal((await moved.get(item)).data.genre, "Field report");
  const history = new Map((await moved.jobs.list()).jobs.map(({id, state}) => [id, state]));
  assert.deepEqual(history, new Map([[job, "succeeded"], [delayedJob, "queued"]]));
  assert.deepEqual((await moved.changes(beforeResearch)).filter(change => change.kind === "research-job" && change.id === job)
    .map(({state}) => state), ["queued", "running", "succeeded"]);
  assert.equal((await moved.jobs.job(delayedJob)).retryAt, retryAt);
  assert.equal(await moved.jobs.claim({canDiscover: true}), null);
  assert.equal((await destination("metis_jobs").where({library: id, id: delayedJob}).first()).provider_retries, 1);
  const cancelled = await send("/jobs/" + delayedJob, {method: "DELETE", key: randomUUID()});
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).state, "cancelled");
  const replayedRetry = await send("/jobs/" + delayedJob + "/retry", {method: "POST", key: delayedRetryKey});
  assert.equal(replayedRetry.status, 200);
  assert.equal((await replayedRetry.json()).state, "cancelled");
  assert.equal((await send("/items/" + item, {token: revoked.token})).status, 401);
  assert.equal((await send("/items/" + item, {token: editor.token})).status, 200);
  assert.deepEqual(Buffer.from(await (await send("/blobs/" + liveDigest)).arrayBuffer()), liveBytes);
  assert.deepEqual(Buffer.from(await (await send("/blobs/" + parkedDigest)).arrayBuffer()), parkedBytes);
  assert.equal(await source.writable(), false);
});

test("live shard replay finishes at a fixed checkpoint while new writes continue", requiresShards, async t => {
  const {hosted, gateway, leftUrl, rightUrl, westFiles, eastFiles} = await hostedFixture(t);
  const [id, item, lateItem, lateKey] = Array.from({length: 4}, randomUUID);
  const owner = randomBytes(32).toString("hex");
  await hosted.provision(id, "west", owner);
  const source = (await hosted.resolveLibrary(id)).library;
  const origin = await gateway();
  const control = database(leftUrl), destination = database(rightUrl);
  t.after(() => Promise.all([control.destroy(), destination.destroy()]));
  const staged = () => destination("metis_libraries").where({id}).first();
  const sourceSequence = async () => BigInt((await control("metis_libraries").where({id}).first("move_sequence")).move_sequence);
  await source.put(item, randomUUID(), 0, {type: "book", title: "Baseline reference"});
  await hosted.prepareMove(id, "east");
  const operation = (await control("metis_library_placements").where({id}).first("move_id")).move_id;
  const checkpoint = (await staged()).move_replayed;
  const bytes = Buffer.from("A file committed before replay started");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const upload = await request(origin, id, "/blobs/" + digest, {token: owner, method: "PUT", body: bytes});
  assert.equal(upload.status, 200);
  await upload.body.cancel();
  for (let revision = 1; revision <= 50; revision++) {
    await source.patch(item, randomUUID(), revision, {title: "Edit before catch-up " + revision});
  }
  const through = await sourceSequence(), cursor = await source.changeCursor();
  const lateData = {type: "book", title: "Created while the mover copied an attachment"};
  const files = fileBlobs(eastFiles, id);
  let lateReceipt;
  const destinationFiles = {forLibrary: () => ({...files, async put(...args) {
    const result = await files.put(...args);
    lateReceipt = await source.put(lateItem, lateKey, 0, lateData);
    return result;
  }})};

  await replayMove({db: control, storage: westFiles}, {db: destination, storage: destinationFiles}, id, operation, checkpoint);
  assert.ok(lateReceipt, "The source must accept a write while a delta file is being copied");
  assert.ok(await sourceSequence() > through);
  assert.equal(BigInt((await staged()).move_replayed), through);
  assert.equal(String((await staged()).cursor), cursor);
  assert.equal(await destination("metis_items").where({library: id, id: lateItem}).first(), undefined);
  assert.deepEqual(await readFile(join(eastFiles, id, digest)), bytes);

  await hosted.move(id, "east");
  const moved = (await hosted.resolveLibrary(id)).library;
  assert.deepEqual(await moved.put(lateItem, lateKey, 0, lateData), lateReceipt);
  assert.equal((await moved.get(lateItem)).data.title, lateData.title);
});

test("institutional collaborators resume notes with their active sessions after a shard move", requiresShards, async t => {
  const issuer = "https://id.example.test/oidc", origin = "https://library.example.test";
  const {hosted, gateway, sockets, leftUrl, rightUrl} = await hostedFixture(t, {identitySettings: {issuer, origin}});
  const id = randomUUID(), note = randomUUID(), expires = Date.now() + 120_000;
  await hosted.provision(id, "west", randomBytes(32).toString("hex"));
  const source = (await hosted.resolveLibrary(id)).library;
  const member = await source.members.issue({name: "Institutional editor", role: "editor", subject: "active-editor"}, issuer);
  const retired = await source.members.issue({name: "Revoked reader", role: "reader", subject: "revoked-reader"}, issuer);
  const browser = await source.members.openInstitution(issuer, "active-editor", expires);
  const signedOut = await source.members.openInstitution(issuer, "active-editor", expires);
  const revoked = await source.members.openInstitution(issuer, "revoked-reader", expires);
  const primary = await gateway(), replica = await gateway();
  const left = database(leftUrl), right = database(rightUrl);
  t.after(() => Promise.all([left.destroy(), right.destroy()]));
  const sessionId = tokenDigest(browser.token);
  const cookie = `__Host-metis-session=${id}.${browser.token}`;
  const notePath = `/v1/libraries/${id}/notes/${note}`;
  async function connectNotes(gatewayOrigin) {
    const socket = new WebSocket(gatewayOrigin.replace("http:", "ws:") + notePath, {origin, headers: {cookie}});
    sockets.push(socket);
    const signal = AbortSignal.timeout(5000);
    await once(socket, "open", {signal});
    const initial = once(socket, "message", {signal});
    socket.send(JSON.stringify({type: "auth", sessionId}));
    return {socket, frame: JSON.parse((await initial)[0].toString())};
  }
  const existing = await connectNotes(primary);
  assert.equal(existing.frame.revision, 0);
  assert.equal((await hosted.prepareMove(id, "east")).state, "copying");
  assert.equal(await right("metis_member_sessions").where({library: id}).first("digest"), undefined);

  const handoff = tokenDigest(randomUUID());
  assert.equal(await source.members.issueDesktopSignIn(issuer, "active-editor", handoff, expires), true);
  const desktop = await source.members.openInstitution(issuer, "active-editor", expires, handoff);
  const expired = await source.members.openInstitution(issuer, "active-editor", expires);
  await left("metis_member_sessions").where({library: id, digest: tokenDigest(expired.token)}).update({expires_ms: Date.now() - 1000});
  await source.members.closeSession(tokenDigest(signedOut.token));
  await source.members.revoke(retired.id);
  const extra = Array.from({length: 250}, () => tokenDigest(randomUUID()));
  await left("metis_member_sessions").insert(extra.map(digest => ({library: id, digest, member: member.id,
    issuer: tokenDigest(issuer), expires_ms: expires})));
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  Y.applyUpdate(doc, Buffer.from(existing.frame.snapshot, "base64"));
  doc.getText("body").insert(0, "Drafted offline during the move");
  const closed = once(existing.socket, "close");
  assert.deepEqual(await hosted.move(id, "east"), {id, shard: "east", region: "asia"});
  assert.equal((await closed)[0], 1012);

  const desktopSession = () => request(replica, id, "/session", {token: desktop.token});
  assert.equal((await (await desktopSession()).json()).id, member.id);
  const resumed = await connectNotes(replica);
  assert.equal(resumed.frame.revision, 0);
  const ack = once(resumed.socket, "message", {signal: AbortSignal.timeout(5000)});
  resumed.socket.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")}));
  assert.deepEqual(JSON.parse((await ack)[0].toString()), {type: "ack", revision: 1});
  const saved = await (await request(replica, id, "/notes/" + note, {token: desktop.token})).json();
  assert.equal(saved.snapshot, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"));

  const sessions = await right("metis_member_sessions").where({library: id}).orderBy("digest").select("digest", "expires_ms");
  assert.deepEqual(sessions.map(row => row.digest), [sessionId, tokenDigest(desktop.token), ...extra].sort());
  assert.ok(sessions.every(row => Number(row.expires_ms) === expires));
  const current = (await hosted.resolveLibrary(id)).library;
  for (const session of [signedOut, revoked, expired]) {
    assert.equal(await current.members.authenticateSession(tokenDigest(session.token), issuer), null);
  }
  assert.equal(await current.members.authenticateSession(sessionId, "https://other.example.test"), null);
  assert.equal((await fetch(replica + "/auth/desktop/sign-out", {method: "POST", body: JSON.stringify({library: id}),
    headers: {authorization: "Bearer " + desktop.token, "content-type": "application/json"}})).status, 204);
  assert.equal((await desktopSession()).status, 401);
  assert.equal(await source.writable(), false);
  assert.equal((await source.note(note)).revision, 0);
});

test("PDF search survives both the snapshot and live tail of a shard move", requiresShards, async t => {
  const {hosted, westFiles} = await hostedFixture(t);
  const id = randomUUID(), itemId = randomUUID(), token = randomBytes(32).toString("hex");
  await hosted.provision(id, "west", token);
  const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const blobs = fileBlobs(westFiles, id);
  await blobs.put(sha256, Readable.from(bytes));
  const {library: source} = await hosted.resolveLibrary(id);
  await source.put(itemId, randomUUID(), 0, {title: "Movable report", type: "report", attachments: [{sha256}]});
  async function extract(page) {
    const {id: job} = await source.jobs.submit(randomUUID(), {mode: "extract", sources: [
      {itemId, sha256, pageRange: {from: page, to: page}}
    ]});
    const claim = await source.jobs.claim({localOnly: true});
    assert.equal(claim.id, job);
    const result = await runResearch(claim.input, blobs, null, new AbortController().signal);
    assert.equal(await source.jobs.finish(claim, result), true);
  }
  await extract(1);
  assert.equal((await source.searchPdfs("native research")).hits[0].page, 1);
  assert.equal((await hosted.prepareMove(id, "east")).state, "copying");
  await extract(2);
  const match = await source.searchPdfs("archive 1974");
  assert.equal(match.hits[0].method, "ocr");
  await hosted.move(id, "east");
  const {library: target} = await hosted.resolveLibrary(id);
  assert.deepEqual(await target.searchPdfs("archive 1974"), match);
  assert.equal((await target.searchPdfs("native research")).hits[0].page, 1);
  assert.deepEqual(await target.changes("0"), await source.changes("0"));
  await target.patch(itemId, randomUUID(), 1, {attachments: []});
  assert.deepEqual(await target.searchPdfs("archive 1974"), {hits: [], next: null});
});
