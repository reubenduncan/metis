import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {maxChangeWaitSeconds} from "../service/changes.mjs";
import {uuid} from "../service/errors.mjs";
import {temporaryLiveMembers} from "./hosted-live-credentials.mjs";

const timeout = 15_000;
const regionHeader = "x-metis-gateway-region";

function origin(value) {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  assert.ok(url.protocol === "https:" || (loopback && url.protocol === "http:"), "Use HTTPS or a loopback HTTP origin");
  assert.ok(!url.username && !url.password && url.pathname === "/" && !url.search && !url.hash, "Use bare gateway and metrics origins");
  return url.origin;
}

function token(value) {
  assert.ok(/^[a-f0-9]{64}$/.test(value ?? ""), "Use an issued benchmark credential");
  return value;
}

async function batches(values, size, run) {
  for (let i = 0; i < values.length; i += size) {
    const results = await Promise.allSettled(values.slice(i, i + size).map((value, index) => run(value, i + index)));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Object.fromEntries([50, 95, 99].map(p => ["p" + p, Math.round(sorted[Math.ceil(p / 100 * sorted.length) - 1])]));
}

async function readMetrics(gateway) {
  const response = await fetch(gateway.metricsOrigin + "/metrics", {headers: {authorization: "Bearer " + gateway.metricsToken},
    redirect: "error", signal: AbortSignal.timeout(timeout)});
  assert.equal(response.status, 200, "Could not read benchmark gateway metrics");
  const samples = new Map((await response.text()).split("\n").filter(line => line && !line.startsWith("#"))
    .map(line => { const split = line.lastIndexOf(" "); return [line.slice(0, split), Number(line.slice(split + 1))]; }));
  const byScope = (name, scope) => samples.get(`metis_websocket_admission_${name}{scope="${scope}"}`);
  const count = (series, channel) => samples.get(`metis_websocket_${series}{channel="${channel}"}`);
  return {
    capacity: byScope("capacity", "gateway"), perLibrary: byScope("capacity", "library"),
    pending: byScope("capacity", "pending"), authenticating: samples.get("metis_websocket_authentication_slots_used"),
    open: count("connections", "events") + count("connections", "notes"),
    authenticated: count("authenticated_connections", "events") + count("authenticated_connections", "notes"),
    changeWaits: samples.get('metis_live_connections{transport="changes"}'),
    noteWaits: samples.get('metis_live_connections{transport="notes"}'),
    mcpSubscriptions: samples.get('metis_live_connections{transport="mcp"}'),
    changeGatewayRejected: samples.get('metis_live_admission_rejections_total{transport="changes",scope="gateway"}'),
    noteGatewayRejected: samples.get('metis_live_admission_rejections_total{transport="notes",scope="gateway"}'),
    gatewayRejected: byScope("rejections_total", "gateway"), libraryRejected: byScope("rejections_total", "library"),
    pendingRejected: byScope("rejections_total", "pending"),
    poolWaiting: [...samples].filter(([name]) => name.startsWith("metis_database_pool_waiting{")).reduce((total, [, waiting]) => total + waiting, 0)
  };
}

async function settled(gateway, connections, {events = 0, notes = 0} = {}) {
  const deadline = performance.now() + timeout;
  let stats;
  do {
    stats = await readMetrics(gateway);
    if (stats.open === connections && stats.authenticated === connections && stats.authenticating === 0 &&
        (stats.changeWaits ?? 0) === events && (stats.noteWaits ?? 0) === notes) return stats;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Expected ${connections} authenticated WebSockets, ${events} reference waits and ${notes} note waits on ${gateway.origin}` +
    ` (saw ${stats.authenticated}, ${stats.changeWaits ?? 0} and ${stats.noteWaits ?? 0})`);
}

function request(gateway, library, path, method = "GET", body) {
  const credential = method === "GET" ? library.readerTokens[0] : library.editorToken;
  return fetch(gateway.origin + "/v1/libraries/" + library.id + path, {method, redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": randomUUID()},
    body: JSON.stringify(body)});
}

function updateNote(doc, text) {
  const vector = Y.encodeStateVector(doc);
  const body = doc.getText("body");
  body.insert(body.length, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString("base64");
}

async function seed(gateway, library) {
  const receipt = await request(gateway, library, "/items/" + library.item, "PUT", {baseRevision: 0,
    data: {type: "book", title: "Hosted live benchmark " + library.item}});
  assert.equal(receipt.status, 200);
  const {cursor, revision} = await receipt.json();
  const text = (library.id + " · Reference evidence.\n").repeat(128);
  const note = await request(gateway, library, "/notes/" + library.item, "PUT", {update: updateNote(library.doc, text)});
  assert.equal(note.status, 200);
  assert.deepEqual(await note.json(), {revision: 1});
  Object.assign(library, {cursor, itemRevision: revision, noteRevision: 1});
}

function connect(gateway, library, channel, sockets, {after = library.cursor, credential = library.readerTokens[0]} = {}) {
  const started = performance.now();
  const address = new URL(`/v1/libraries/${library.id}/${channel === "events" ? "events" : "notes/" + library.item}`, gateway.origin);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(address, {handshakeTimeout: timeout});
  const doc = channel === "notes" ? new Y.Doc() : null;
  const peer = {socket, channel, gateway, credential, doc, revision: -1, cursor: null, failure: null};
  sockets.add(socket);
  let check;
  function fail(error) {
    peer.failure ??= error;
    check?.();
  }
  socket.once("unexpected-response", (_request, response) => {
    response.resume();
    const error = new Error("WebSocket upgrade returned HTTP " + response.statusCode);
    error.status = response.statusCode;
    error.retryAfter = response.headers["retry-after"];
    fail(error);
    socket.terminate();
  });
  socket.on("error", fail);
  socket.once("close", code => {
    sockets.delete(socket);
    doc?.destroy();
    fail(Object.assign(new Error("WebSocket closed with code " + code), {closeCode: code}));
  });
  socket.once("open", () => socket.send(JSON.stringify({type: "auth", token: credential, heartbeat: true,
    ...(channel === "events" ? {after} : {deltas: true})})));
  socket.on("message", raw => {
    try {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "heartbeat") {
        assert.ok(Number.isSafeInteger(frame.intervalMs) && frame.intervalMs > 0);
        return;
      }
      if (channel === "events" && frame.type === "ready") {
        assert.equal(peer.cursor, null);
        assert.equal(frame.cursor, after);
        peer.cursor = after;
      } else if (channel === "events" && frame.type === "changes") {
        assert.ok(peer.cursor !== null && frame.changes.length > 0);
        for (const change of frame.changes) {
          assert.equal(change.id, library.item, "Another reference reached a dedicated benchmark change feed");
          assert.equal(change.cursor, String(BigInt(peer.cursor) + 1n));
          peer.cursor = change.cursor;
          peer.receipt = change;
        }
        assert.equal(frame.cursor, peer.cursor);
      } else if (channel === "notes" && ["delta", "snapshot"].includes(frame.type)) {
        if (frame.type === "delta") assert.equal(frame.baseRevision, peer.revision);
        assert.ok(frame.revision > peer.revision);
        Y.applyUpdate(doc, Buffer.from(frame.update ?? frame.snapshot, "base64"));
        peer.revision = frame.revision;
      } else assert.fail("Unexpected benchmark frame " + frame.type);
      check?.();
    } catch (error) { fail(error); }
  });
  peer.until = predicate => new Promise((resolve, reject) => {
    assert.equal(check, undefined, "A WebSocket already has an outstanding observation");
    const timer = setTimeout(() => fail(Object.assign(new Error(`Timed out waiting for ${channel} in library ${library.id}`),
      {code: "ETIMEDOUT"})), timeout);
    check = () => {
      try {
        if (peer.failure) throw peer.failure;
        if (!predicate(peer)) return;
        resolve();
      } catch (error) { reject(error); }
      clearTimeout(timer);
      check = undefined;
    };
    check();
  });
  return peer.until(entry => entry.cursor !== null || entry.revision >= 0).then(() => {
    peer.authenticationMs = performance.now() - started;
    library.usedReaders.add(credential);
    if (doc) assert.equal(doc.getText("body").toString(), library.doc.getText("body").toString());
    return peer;
  }).catch(error => {
    socket.terminate();
    throw error;
  });
}

function noteEdit(library, round) {
  return "\nEdit " + round + " in " + library.id;
}

async function edit(gateway, library, round, timings) {
  const title = `Hosted benchmark ${library.item} edit ${round}`;
  const note = updateNote(library.doc, noteEdit(library, round));
  const expectedText = library.doc.getText("body").toString();
  const revision = library.noteRevision + 1;
  const cursor = String(BigInt(library.cursor) + 1n);
  const started = performance.now();
  const notes = Promise.all(library.peers.filter(peer => peer.channel === "notes").map(peer => peer.until(entry => {
    if (entry.revision < revision) return false;
    assert.equal(entry.revision, revision);
    assert.equal(entry.doc.getText("body").toString(), expectedText);
    return true;
  }))).then(() => timings.notes.push(performance.now() - started));
  const events = Promise.all(library.peers.filter(peer => peer.channel === "events").map(peer => peer.until(entry => {
    if (entry.cursor !== cursor) return false;
    assert.equal(entry.receipt.revision, library.itemRevision + 1);
    return true;
  }))).then(() => timings.events.push(performance.now() - started));
  const changes = Promise.all([
    request(gateway, library, "/notes/" + library.item, "PUT", {update: note}),
    request(gateway, library, "/items/" + library.item, "PATCH", {baseRevision: library.itemRevision, fields: {title}})
  ]).then(async ([updatedNote, updatedItem]) => {
    assert.equal(updatedNote.status, 200, "Note write failed under load");
    assert.equal(updatedItem.status, 200, "Reference write failed under load");
    assert.deepEqual(await updatedNote.json(), {revision});
    assert.deepEqual(await updatedItem.json(), {id: library.item, revision: library.itemRevision + 1, cursor});
    timings.writes.push(performance.now() - started);
  });
  const results = await Promise.allSettled([notes, events, changes]);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  Object.assign(library, {cursor, noteRevision: revision, itemRevision: library.itemRevision + 1, title, lastWriter: gateway});
}

async function ready(origin) {
  const response = await fetch(origin + "/ready", {redirect: "error", signal: AbortSignal.timeout(2000)}).catch(() => null);
  if (!response) return {healthy: false};
  await response.body?.cancel();
  return {healthy: response.ok, region: response.headers.get(regionHeader)};
}

async function closePeer(peer) {
  if (peer.socket.readyState === WebSocket.CLOSED) return;
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      peer.socket.off("close", closed);
      reject(new Error("Timed out closing a benchmark WebSocket"));
    }, timeout);
    function closed() { clearTimeout(deadline); resolve(); }
    peer.socket.once("close", closed);
    peer.socket.close();
  });
}

function requestWait(gateway, {library, peer, checkpoint}, signal) {
  const path = `/v1/libraries/${library.id}` + (peer.channel === "notes"
    ? `/notes/${library.item}/changes?after=${checkpoint.revision}&vector=${checkpoint.vector}&wait=${maxChangeWaitSeconds}`
    : `/changes?after=${checkpoint}&wait=${maxChangeWaitSeconds}`);
  return fetch(gateway.origin + path, {redirect: "error", signal,
    headers: {authorization: "Bearer " + peer.credential}});
}

async function waitForEdit(gateway, wait, stop, region) {
  for (;;) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(maxChangeWaitSeconds * 1000 + timeout)]);
    const response = await requestWait(gateway, wait, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`HTTP ${wait.peer.channel} wait for library ${wait.library.id} returned ${response.status}`),
        {status: response.status, retryAfter: response.headers.get("retry-after")});
    }
    if (region) assert.equal(response.headers.get(regionHeader), region, "The HTTP wait reached the wrong gateway");
    if (wait.peer.channel === "notes") {
      if (response.status === 204) continue;
      assert.equal(response.status, 200);
      const frame = await response.json();
      return {frame, deliveredAt: performance.now()};
    }
    const {changes} = await response.json();
    assert.ok(Array.isArray(changes));
    if (changes.length) return {changes, deliveredAt: performance.now()};
  }
}

function noteCheckpoint(library) {
  return {revision: library.noteRevision, vector: Buffer.from(Y.encodeStateVector(library.doc)).toString("base64url"),
    snapshot: Y.encodeStateAsUpdate(library.doc), verifiedUpdates: new Set()};
}

function countTransports(targets) {
  const notes = targets.filter(({peer}) => peer.channel === "notes").length;
  return {notes, events: targets.length - notes};
}

async function holdHttpWaits(gateway, targets, socketCount, batchSize, active, region) {
  const waits = [];
  const checkpoints = new Map();
  const counts = {events: 0, notes: 0};
  for (let offset = 0; offset < targets.length; offset += batchSize) {
    for (const {library, peer, route = gateway} of targets.slice(offset, offset + batchSize)) {
      const controller = new AbortController();
      let checkpoint = library.cursor;
      if (peer.channel === "notes") {
        if (!checkpoints.has(library)) checkpoints.set(library, noteCheckpoint(library));
        checkpoint = checkpoints.get(library);
      }
      const wait = {library, peer, checkpoint, controller};
      wait.delivery = waitForEdit(route, wait, controller.signal, region)
        .finally(() => { wait.endedAt = performance.now(); });
      void wait.delivery.catch(() => {});
      active.add(wait);
      waits.push(wait);
      counts[peer.channel]++;
    }
    await settled(gateway, socketCount, counts);
  }
  return waits;
}

async function stopHttpWaits(active) {
  for (const {controller} of active) controller.abort();
  await Promise.allSettled([...active].map(({delivery}) => delivery));
  active.clear();
}

function nextReceipt(library) {
  return {id: library.item, revision: library.itemRevision + 1, cursor: String(BigInt(library.cursor) + 1n)};
}

function verifyDelivery(wait, {changes, frame}, {receipt, noteRevision, noteText}) {
  if (wait.peer.channel === "events") {
    assert.deepEqual(changes, [receipt], "A held HTTP request missed its reference edit");
    return;
  }
  const {checkpoint} = wait;
  assert.equal(frame.type, "delta", "A small edit should arrive as a note delta");
  assert.equal(frame.baseRevision, checkpoint.revision);
  assert.equal(frame.revision, noteRevision);
  if (checkpoint.verifiedUpdates.has(frame.update)) return;
  const update = Buffer.from(frame.update, "base64");
  assert.ok(update.length < checkpoint.snapshot.length, "The note delta should be smaller than the snapshot");
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, checkpoint.snapshot);
    Y.applyUpdate(doc, update);
    assert.equal(doc.getText("body").toString(), noteText, "The HTTP delta did not recover the edited note");
    checkpoint.verifiedUpdates.add(frame.update);
  } finally {
    doc.destroy();
  }
}

async function editWithHttpWaits(gateway, library, round, timings, waits = [], httpTimings) {
  if (!waits.length) {
    await edit(gateway, library, round, timings);
    return;
  }
  const expected = {receipt: nextReceipt(library), noteRevision: library.noteRevision + 1,
    noteText: library.doc.getText("body").toString() + noteEdit(library, round)};
  const started = performance.now();
  const timer = setTimeout(() => {
    const error = new Error(`Timed out waiting for HTTP edits in library ${library.id}`);
    for (const {controller} of waits) controller.abort(error);
  }, timeout);
  const last = {};
  const received = Promise.all(waits.map(async wait => {
    const delivery = await wait.delivery;
    verifyDelivery(wait, delivery, expected);
    assert.ok(delivery.deliveredAt >= started, "The HTTP wait finished before its edit started");
    const {channel} = wait.peer;
    last[channel] = Math.max(last[channel] ?? 0, delivery.deliveredAt - started);
  })).finally(() => clearTimeout(timer));
  const results = await Promise.allSettled([edit(gateway, library, round, timings), received]);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  if (httpTimings) for (const [channel, elapsed] of Object.entries(last)) httpTimings[channel].push(elapsed);
}

function halfPerChannel(peers) {
  return ["events", "notes"].flatMap(channel => {
    const matching = peers.filter(peer => peer.channel === channel);
    return matching.slice(0, Math.floor(matching.length / 2));
  });
}

async function mixedHttpCapacity({gateways, capacities, libraries, sockets, startRound, connectConcurrency, concurrentLibraries}) {
  const rounds = 3;
  const dropped = gateways.map(gateway => libraries.flatMap(library => {
    const retired = new Set(halfPerChannel(library.peers.filter(peer => peer.gateway === gateway)));
    library.peers = library.peers.filter(peer => !retired.has(peer));
    return [...retired].map(peer => ({library, peer}));
  }));
  const counts = dropped.map(countTransports);
  assert.ok(counts.every(({events, notes}) => events && notes), "Reserve space for both types of HTTP wait on each gateway");
  await batches(dropped.flat(), connectConcurrency, ({peer}) => closePeer(peer));
  const socketsPerGateway = capacities.map((stats, index) => stats.capacity - dropped[index].length);
  await Promise.all(gateways.map((gateway, index) => settled(gateway, socketsPerGateway[index])));

  const httpTimings = {events: [], notes: []};
  const timings = {notes: [], events: [], writes: []};
  const verifiedLibraries = new Set(dropped.flat().map(({library}) => library));
  for (let round = 0; round < rounds; round++) {
    const active = new Set();
    try {
      await batches(gateways, gateways.length, async (gateway, index) => {
        const batchSize = Math.min(connectConcurrency, capacities[index].pending);
        const waits = await holdHttpWaits(gateway, dropped[index], socketsPerGateway[index], batchSize, active);
        if (round === 0) {
          const before = await readMetrics(gateway);
          await batches(["events", "notes"], 2, async channel => {
            const wait = waits.find(({peer}) => peer.channel === channel);
            const rejected = await requestWait(gateway, wait, AbortSignal.timeout(timeout));
            assert.equal(rejected.status, 429, `An HTTP ${channel} wait bypassed the shared gateway limit`);
            assert.equal(rejected.headers.get("retry-after"), "1");
            assert.equal((await rejected.json()).details.capacity, "gateway");
          });
          const after = await readMetrics(gateway);
          assert.equal(after.changeGatewayRejected - before.changeGatewayRejected, 1);
          assert.equal(after.noteGatewayRejected - before.noteGatewayRejected, 1);
        }
      });
      const byLibrary = Map.groupBy(active, wait => wait.library);
      await batches(libraries, concurrentLibraries, (library, index) => editWithHttpWaits(
        gateways[(round + index) % gateways.length], library, startRound + round, timings, byLibrary.get(library), httpTimings));
    } finally {
      await stopHttpWaits(active);
    }
  }
  await Promise.all(gateways.map((gateway, index) => settled(gateway, socketsPerGateway[index])));
  await batches(gateways, gateways.length, (gateway, index) => batches(dropped[index],
    Math.min(connectConcurrency, capacities[index].pending), async ({library, peer}) => {
      library.peers.push(await connect(gateway, library, peer.channel, sockets, {credential: peer.credential}));
    }));
  await Promise.all(gateways.map((gateway, index) => settled(gateway, capacities[index].capacity)));
  const totals = countTransports(dropped.flat());
  return {rounds, socketsPerGateway, changeWaitsPerGateway: counts.map(({events}) => events),
    noteWaitsPerGateway: counts.map(({notes}) => notes), refusedAtGatewayLimit: gateways.map(() => 1),
    refusedNoteWaitsAtGatewayLimit: gateways.map(() => 1), librariesVerified: verifiedLibraries.size,
    receiptDeliveries: rounds * totals.events, noteDeliveries: rounds * totals.notes,
    latencyMs: {httpChanges: percentiles(httpTimings.events), httpNotes: percentiles(httpTimings.notes), ...Object.fromEntries(Object.entries(timings)
      .map(([name, values]) => [name, percentiles(values)]))}};
}

function reconnectable(error) {
  return [429, 502, 503, 504].includes(error.status) || [1006, 1011, 1012, 1013].includes(error.closeCode) ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]
      .includes(error.code ?? error.cause?.code) || error.name === "TimeoutError";
}

async function recoverCapacity({gateways, libraries, sockets, capacities, recoveryOrigin, failGateway, failoverWaitMs,
  rounds, concurrentLibraries, connectConcurrency, verifyHttpWaits}) {
  const [departing, survivor] = gateways;
  const [departingHealth, survivorHealth] = await Promise.all(gateways.map(gateway => ready(gateway.origin)));
  assert.ok(departingHealth.healthy && survivorHealth.healthy && departingHealth.region && survivorHealth.region &&
    departingHealth.region !== survivorHealth.region,
    "The failover requires two ready gateways with distinct region labels");
  const edge = recoveryOrigin && {origin: recoveryOrigin};
  if (edge) assert.deepEqual(await ready(edge.origin), departingHealth, "The edge must start on the departing gateway");

  const displaced = [], released = [], departingHttp = [], survivingHttp = [];
  function useHttp(library, peers, targets) {
    if (!verifyHttpWaits) return peers;
    const replaced = new Set(halfPerChannel(peers));
    for (const peer of replaced) targets.push({library, peer});
    released.push(...replaced);
    return peers.filter(peer => !replaced.has(peer));
  }

  for (const library of libraries) {
    const previous = library.peers.filter(peer => peer.gateway === departing);
    const staying = library.peers.filter(peer => peer.gateway === survivor);
    const count = Math.min(previous.length, Math.floor(staying.length / 2));
    const migrating = new Set([...previous.filter(peer => peer.channel === "notes").slice(0, Math.ceil(count / 2)),
      ...previous.filter(peer => peer.channel === "events").slice(0, Math.floor(count / 2))]);
    assert.equal(migrating.size, count, "Each library must have a balanced set of departing subscribers");
    for (const peer of useHttp(library, [...migrating], departingHttp)) displaced.push({library, peer});
    released.push(...previous.filter(peer => !migrating.has(peer)), ...staying.slice(0, count));
    library.peers = useHttp(library, staying.slice(count), survivingHttp);
  }
  assert.ok(displaced.some(({peer}) => peer.channel === "notes") && displaced.some(({peer}) => peer.channel === "events"),
    "Reserve failover capacity for both live channels");
  if (verifyHttpWaits) assert.ok([departingHttp, survivingHttp].map(countTransports).every(({events, notes}) => events && notes),
    "Reserve both types of HTTP wait on each gateway for mixed failover");
  await batches(released, connectConcurrency, closePeer);
  const lost = displaced.length + departingHttp.length;
  const survivorCapacity = capacities[1].capacity;
  const reservedSockets = survivorCapacity - lost - survivingHttp.length;
  const [, reserved] = await Promise.all([settled(departing, displaced.length), settled(survivor, reservedSockets)]);
  const active = new Set();
  let oldHttp = [], stayingHttp = [];
  try {
    const waitBatchSize = index => Math.min(connectConcurrency, capacities[index].pending);
    await batches(gateways, gateways.length, async (gateway, index) => {
      if (index === 0) oldHttp = await holdHttpWaits(gateway, departingHttp, displaced.length,
        waitBatchSize(index), active, departingHealth.region);
      else stayingHttp = await holdHttpWaits(gateway, survivingHttp, reservedSockets,
        waitBatchSize(index), active, survivorHealth.region);
    });
    const outageStarted = performance.now();
    assert.ok([...active].every(wait => !wait.endedAt), "An HTTP wait ended before the outage");
    await failGateway(departing);
    const observeUntil = outageStarted + failoverWaitMs;
    let observedAt;
    for (;;) {
      const failed = !(await ready(departing.origin)).healthy;
      if (failed) observedAt ??= performance.now();
      const closed = displaced.every(({peer}) => peer.socket.readyState === WebSocket.CLOSED) && oldHttp.every(wait => wait.endedAt);
      if (failed && closed) break;
      assert.ok(performance.now() < observeUntil, "The departing gateway stayed ready or retained live connections");
      await delay(100);
    }
    const interrupted = await Promise.allSettled(oldHttp.map(wait => wait.delivery));
    for (const result of interrupted) assert.ok(result.status === "rejected" && result.reason.status !== 429 && reconnectable(result.reason),
      "The outage did not interrupt an admitted HTTP wait");
    const disconnectedMs = Math.round(performance.now() - observedAt);
    const deadline = observedAt + failoverWaitMs;
    const recovery = edge ? {...survivor, origin: edge.origin} : survivor;
    for (;;) {
      const state = await ready(recovery.origin);
      if (state.healthy && state.region === survivorHealth.region) break;
      assert.ok(performance.now() < deadline, "The surviving gateway did not become ready on the recovery route");
      await delay(100);
    }

    const replayLatency = [], httpReplayLatency = {events: [], notes: []}, timing = {notes: [], events: [], writes: []};
    const outageWaits = Map.groupBy(stayingHttp, wait => wait.library);
    // Write while the displaced clients are offline so every reconnect must recover missed state.
    await batches(libraries, concurrentLibraries, library => editWithHttpWaits(recovery, library, rounds + 2, timing, outageWaits.get(library)));
    await stopHttpWaits(active);
    const outageEdits = new Map(libraries.map(library => [library, {
      receipt: {id: library.item, revision: library.itemRevision, cursor: library.cursor},
      noteRevision: library.noteRevision, noteText: library.doc.getText("body").toString()
    }]));
    const reconnectAt = performance.now();
    let retries = 0;
    await batches([...displaced, ...oldHttp], connectConcurrency, async target => {
      const {library, peer: previous, checkpoint} = target;
      const started = performance.now();
      const expected = outageEdits.get(library);
      for (;;) {
        assert.ok(performance.now() < deadline, "Timed out reconnecting displaced clients");
        let peer;
        try {
          if (checkpoint !== undefined) {
            const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
            const delivery = await waitForEdit(recovery, target, signal, survivorHealth.region);
            verifyDelivery(target, delivery, expected);
            httpReplayLatency[previous.channel].push(delivery.deliveredAt - started);
          } else {
            peer = await connect(recovery, library, previous.channel, sockets, {after: previous.cursor, credential: previous.credential});
            if (peer.channel === "events") {
              await peer.until(entry => entry.cursor === library.cursor);
              assert.deepEqual(peer.receipt, expected.receipt);
            } else assert.equal(peer.revision, library.noteRevision);
            library.peers.push(peer);
          }
          replayLatency.push(performance.now() - started);
          break;
        } catch (error) {
          peer?.socket.terminate();
          if (!reconnectable(error)) throw error;
          retries++;
          const afterMs = /^\d+$/.test(error.retryAfter ?? "") ? Number(error.retryAfter) * 1000 : Date.parse(error.retryAfter) - Date.now();
          const wait = Number.isFinite(afterMs) ? Math.max(50, afterMs) : 250;
          await delay(Math.min(Math.max(0, deadline - performance.now()), wait + Math.random() * 250));
        }
      }
    });
    const recoveredTargets = [...survivingHttp, ...departingHttp.map(target => ({...target, route: recovery}))];
    const socketCount = survivorCapacity - recoveredTargets.length;
    const recoveredWaits = await holdHttpWaits(survivor, recoveredTargets, socketCount, waitBatchSize(1), active, survivorHealth.region);
    const recoveredCounts = countTransports(recoveredWaits);
    const saturated = await settled(survivor, socketCount, recoveredCounts);
    const recoveredAt = performance.now();
    assert.ok(recoveredAt <= deadline, "Gateway recovery exceeded the configured time limit");
    const liveWaits = Map.groupBy(recoveredWaits, wait => wait.library);
    await batches(libraries, concurrentLibraries, library => editWithHttpWaits(recovery, library, rounds + 3, timing, liveWaits.get(library)));
    await settled(survivor, socketCount);
    const interruptedCounts = countTransports(oldHttp);
    const outageCounts = countTransports(stayingHttp);
    const httpReport = channel => ({interrupted: interruptedCounts[channel], receivedDuringOutage: outageCounts[channel],
      replayed: httpReplayLatency[channel].length, receivedAfterRecovery: recoveredCounts[channel],
      replayLatencyMs: percentiles(httpReplayLatency[channel])});
    return {departingRegion: departingHealth.region, survivingRegion: survivorHealth.region, lost,
      replayedEvents: displaced.filter(({peer}) => peer.channel === "events").length,
      restoredNotes: displaced.filter(({peer}) => peer.channel === "notes").length,
      authenticatedOnSurvivor: saturated.authenticated + recoveredWaits.length, librariesVerified: libraries.length, retries,
      ...(verifyHttpWaits && {httpChanges: httpReport("events"), httpNotes: httpReport("notes")}),
      rejectedWhileAuthenticating: saturated.pendingRejected - reserved.pendingRejected,
      disconnectedMs, recoveryMs: Math.round(recoveredAt - observedAt),
      reconnectWindowMs: Math.round(recoveredAt - reconnectAt), replayLatencyMs: percentiles(replayLatency)};
  } finally {
    await stopHttpWaits(active);
  }
}

export async function hostedLiveCapacity(config, {failGateway} = {}) {
  const {rounds = 36, roundIntervalMs = 1_000, concurrentLibraries = 8, connectConcurrency = 48, verifyHttpWaits = false} = config;
  for (const value of [rounds, concurrentLibraries, connectConcurrency]) assert.ok(Number.isSafeInteger(value) && value > 0);
  assert.ok(Number.isSafeInteger(roundIntervalMs) && roundIntervalMs >= 0);
  assert.equal(typeof verifyHttpWaits, "boolean");
  assert.equal(config.gateways.length, 2, "Configure two dedicated gateways");
  const gateways = config.gateways.map(entry => ({origin: origin(entry.origin), metricsOrigin: origin(entry.metricsOrigin),
    metricsToken: token(entry.metricsToken)}));
  assert.notEqual(gateways[0].origin, gateways[1].origin);
  assert.notEqual(gateways[0].metricsOrigin, gateways[1].metricsOrigin);
  const recoveryOrigin = config.failoverOrigin && origin(config.failoverOrigin);
  const failoverWaitMs = config.failoverWaitMs ?? 120_000;
  if (recoveryOrigin) {
    assert.ok(!gateways.some(gateway => gateway.origin === recoveryOrigin), "Use a separate edge for the failover origin");
    assert.equal(typeof failGateway, "function", "Configure how the departing gateway will be taken offline");
  }
  if (failGateway) assert.ok(Number.isSafeInteger(failoverWaitMs) && failoverWaitMs >= 1000 && failoverWaitMs <= 600_000);
  assert.ok(config.libraries.length >= 2 && new Set(config.libraries.map(entry => entry.id)).size === config.libraries.length,
    "Configure distinct benchmark libraries spanning both shards");
  assert.ok(config.libraries.every(entry => /^[a-z][a-z0-9-]{0,79}$/.test(entry.shard ?? "")), "Use configured shard names");
  assert.ok(new Set(config.libraries.map(entry => entry.shard)).size >= 2, "Use libraries from at least two shards");
  const libraries = config.libraries.map(entry => {
    const id = uuid(entry.id), shard = entry.shard;
    if (entry.ownerToken !== undefined) {
      assert.ok(entry.editorToken === undefined && entry.readerTokens === undefined,
        "Supply only the owner token when the benchmark creates its member credentials");
      return {id, shard, ownerToken: token(entry.ownerToken)};
    }
    assert.ok(Array.isArray(entry.readerTokens) && entry.readerTokens.length > 0,
      "Supply an owner token or one editor and at least one reader credential for each dedicated library");
    return {id, shard, editorToken: token(entry.editorToken), readerTokens: entry.readerTokens.map(token)};
  });
  const managed = libraries.filter(library => library.ownerToken);
  const credentialLifetimeMs = config.credentialLifetimeMs ?? 30 * 60_000;
  if (managed.length) {
    assert.ok(Number.isSafeInteger(credentialLifetimeMs) && credentialLifetimeMs > (rounds - 1) * roundIntervalMs,
      "Benchmark credentials must remain valid for the workload");
  }
  const credentials = managed.length ? temporaryLiveMembers(Date.now() + credentialLifetimeMs) : null;
  let departed, failure, result;
  const sockets = new Set();
  const timings = {authentication: [], events: [], notes: [], writes: []};
  try {
    const initial = await Promise.all(gateways.map(readMetrics));
    for (const stats of initial) {
      assert.equal(stats.open + (stats.changeWaits ?? 0) + (stats.noteWaits ?? 0) + (stats.mcpSubscriptions ?? 0), 0,
        "Use dedicated benchmark gateways without other live clients");
      assert.ok(stats.perLibrary >= 4 && stats.capacity >= stats.perLibrary + 2 * (libraries.length - 1),
        "Allow at least two connections per neighboring library after filling the busy library");
      assert.ok(stats.capacity <= stats.perLibrary * libraries.length, "Provide enough libraries to fill each gateway");
      assert.ok(stats.pending > 0, "Enable hosted live admission and metrics");
    }
    for (const [index, library] of libraries.entries()) {
      library.seats = initial.map(stats => {
        if (index === 0) return stats.perLibrary;
        const available = stats.capacity - stats.perLibrary, neighbors = libraries.length - 1;
        return Math.floor(available / neighbors) + Number(index - 1 < available % neighbors);
      });
      Object.assign(library, {item: randomUUID(), doc: new Y.Doc(), peers: [], usedReaders: new Set()});
    }
    if (credentials) {
      await batches(managed, concurrentLibraries, library => credentials.checkOwner(gateways, library));
      await batches(managed, concurrentLibraries, async (library, index) => {
        const readers = library.seats.reduce((total, count) => total + Math.ceil(count / 2), 0);
        Object.assign(library, await credentials.prepare(gateways[index % 2], gateways[(index + 1) % 2], library, readers));
      });
    }
    await batches(libraries, concurrentLibraries, (library, index) => seed(gateways[index % 2], library));
    const busy = libraries[0];
    async function fill(gateway, stats, library, index) {
      const count = library.seats[index];
      const offset = index === 0 ? 0 : Math.ceil(library.seats[0] / 2);
      await batches(Array.from({length: count}, (_, i) => i), Math.min(connectConcurrency, stats.pending), async i => {
        const reader = (Math.floor(i / 2) + offset) % library.readerTokens.length;
        const peer = await connect(gateway, library, i % 2 ? "events" : "notes", sockets, {credential: library.readerTokens[reader]});
        library.peers.push(peer);
        timings.authentication.push(peer.authenticationMs);
      });
    }
    await batches(gateways, gateways.length, async (gateway, index) => {
      const stats = initial[index];
      await fill(gateway, stats, busy, index);
      await assert.rejects(connect(gateway, busy, "events", sockets), {closeCode: 1013});
      const neighbors = libraries.slice(1);
      for (const library of neighbors) await fill(gateway, stats, library, index);
      await assert.rejects(connect(gateway, neighbors[0], "notes", sockets), {status: 429, retryAfter: "1"});
    });
    const saturated = await Promise.all(gateways.map((gateway, index) => settled(gateway, initial[index].capacity)));
    for (const [i, stats] of saturated.entries()) {
      assert.equal(stats.libraryRejected - initial[i].libraryRejected, 1);
      assert.equal(stats.gatewayRejected - initial[i].gatewayRejected, 1);
    }
    const verified = new Set();
    const sqlPoolWaiting = saturated.map(stats => stats.poolWaiting);
    const loadStarted = performance.now();
    for (let round = 0; round < rounds; round++) {
      const started = performance.now();
      const active = Array.from({length: Math.min(concurrentLibraries, libraries.length)}, (_, i) =>
        libraries[(round * concurrentLibraries + i) % libraries.length]);
      const load = batches(active, concurrentLibraries, async (library, index) => {
        await edit(gateways[(round + index) % 2], library, round + 1, timings);
        verified.add(library);
      });
      const samples = await Promise.allSettled([load, ...gateways.map(readMetrics)]);
      const failed = samples.find(sample => sample.status === "rejected");
      if (failed) throw failed.reason;
      for (const [i, {value: stats}] of samples.slice(1).entries()) {
        assert.equal(stats.authenticated, saturated[i].authenticated, "An authenticated connection was lost during load");
        sqlPoolWaiting[i] = Math.max(sqlPoolWaiting[i], stats.poolWaiting);
      }
      const remaining = started + roundIntervalMs - performance.now();
      if (round + 1 < rounds && remaining > 0) await delay(remaining);
    }
    const activeWindowMs = Math.round(performance.now() - loadStarted);

    const previousCursor = busy.cursor;
    const detached = ["notes", "events"].map(channel => busy.peers.find(peer => peer.gateway === gateways[0] && peer.channel === channel));
    await Promise.all(detached.map(closePeer));
    busy.peers = busy.peers.filter(peer => !detached.includes(peer));
    await settled(gateways[0], initial[0].capacity - detached.length);
    await edit(gateways[1], busy, rounds + 1, timings);
    verified.add(busy);
    const replay = await connect(gateways[0], busy, "events", sockets, {after: previousCursor});
    await replay.until(peer => peer.cursor === busy.cursor);
    assert.deepEqual(replay.receipt, {id: busy.item, revision: busy.itemRevision, cursor: busy.cursor});
    const restored = await connect(gateways[0], busy, "notes", sockets);
    assert.equal(restored.revision, busy.noteRevision);
    busy.peers.push(replay, restored);
    const final = await Promise.all(gateways.map((gateway, index) => settled(gateway, initial[index].capacity)));
    await batches([...verified], concurrentLibraries, async library => {
      const gateway = gateways.find(candidate => candidate !== library.lastWriter);
      const [item, note] = await Promise.all([request(gateway, library, "/items/" + library.item),
        request(gateway, library, "/notes/" + library.item)]);
      assert.equal(item.status, 200);
      assert.equal(note.status, 200);
      const {data, revision} = await item.json();
      assert.equal(data.title, library.title);
      assert.equal(revision, library.itemRevision);
      const state = await note.json();
      const document = new Y.Doc();
      try {
        Y.applyUpdate(document, Buffer.from(state.snapshot, "base64"));
        assert.equal(state.revision, library.noteRevision);
        assert.equal(document.getText("body").toString(), library.doc.getText("body").toString());
      } finally { document.destroy(); }
    });
    result = {libraries: libraries.length, shards: new Set(libraries.map(library => library.shard)).size, rounds, activeWindowMs,
      connectionsPerGateway: final.map(stats => stats.open), librariesEdited: verified.size, editPairs: timings.notes.length,
      authenticatedReaderCredentials: libraries.reduce((total, library) => total + library.usedReaders.size, 0),
      refusedAtLibraryLimit: saturated.map((stats, i) => stats.libraryRejected - initial[i].libraryRejected),
      refusedAtGatewayLimit: saturated.map((stats, i) => stats.gatewayRejected - initial[i].gatewayRejected),
      peakSampledSqlPoolWaiting: sqlPoolWaiting,
      replayedEvent: true, restoredNote: true, latencyMs: Object.fromEntries(Object.entries(timings).map(([name, values]) => [name, percentiles(values)]))};
    if (verifyHttpWaits) result.mixedHttp = await mixedHttpCapacity({gateways, capacities: initial, libraries, sockets,
      startRound: rounds + 2, connectConcurrency, concurrentLibraries});
    if (failGateway) {
      const loseGateway = gateway => {
        departed = gateway;
        return failGateway(gateway);
      };
      result.failover = await recoverCapacity({gateways, libraries, sockets, capacities: initial, recoveryOrigin, failGateway: loseGateway, failoverWaitMs,
        rounds: rounds + (result.mixedHttp?.rounds ?? 0), concurrentLibraries, connectConcurrency, verifyHttpWaits});
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const library of libraries) library.doc?.destroy();
    if (credentials) {
      const failures = [];
      await batches(managed, concurrentLibraries, async library => {
        try { await credentials.revoke(gateways, library, departed); }
        catch (error) { failures.push(error); }
      });
      const {editorsIssued, readersIssued, revoked} = credentials.stats;
      if (!failure && !failures.length && revoked !== editorsIssued + readersIssued) {
        failures.push(new Error("Revocation count differs from the number of issued benchmark credentials"));
      }
      if (failures.length) throw new AggregateError(failure ? [failure, ...failures] : failures,
        "Benchmark credential cleanup failed. Remaining credentials expire automatically.");
    }
  }
  return credentials ? {...result, credentials: credentials.stats} : result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 3, "Pass the path to a hosted live benchmark configuration");
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  const failGateway = config.failoverOrigin && (gateway => {
    console.error("Take the dedicated benchmark gateway at " + gateway.origin + " offline. Keep it offline until the report finishes.");
  });
  console.log(JSON.stringify(await hostedLiveCapacity(config, {failGateway}), null, 2));
}
