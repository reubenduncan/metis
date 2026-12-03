import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once, on} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {WebSocket} from "ws";
import * as Y from "yjs";

const regionHeader = "x-metis-gateway-region";
const digest = value => createHash("sha256").update(value).digest("hex");

function gatewayUrl(value) {
  const url = URL.parse(value ?? "");
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url?.hostname);
  if (!url || !(url.protocol === "https:" || (loopback && url.protocol === "http:")) ||
      url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Configure HTTPS origins for the edge and both regional gateways");
  }
  return url.origin;
}

async function eventually(description, deadline, check) {
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error("Timed out " + description);
}

export async function regionalDrill({edge, primary, secondary, library, token, failPrimary, announce = console.log,
  maxRecoveryMs = 45000, outageWaitMs = 120000}) {
  edge = gatewayUrl(edge);
  primary = gatewayUrl(primary);
  secondary = gatewayUrl(secondary);
  if (new Set([edge, primary, secondary]).size !== 3 ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(library ?? "") || !/^[0-9a-f]{64}$/.test(token ?? "")) {
    throw new Error("Use three distinct origins and a provisioned drill library with its owner token");
  }
  if (![maxRecoveryMs, outageWaitMs].every(value => Number.isSafeInteger(value) && value >= 1000 && value <= 600000)) {
    throw new Error("Configure failover deadlines between 1 and 600 seconds");
  }
  const endpoint = "/v1/libraries/" + library;
  const sockets = new Set();
  const fetchOptions = {redirect: "error", cache: "no-store"};
  function request(base, path, {method = "GET", body, key, range} = {}) {
    return fetch(base + endpoint + path, {...fetchOptions, method, signal: AbortSignal.timeout(8000),
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body), headers: {authorization: "Bearer " + token,
        ...(key && {"idempotency-key": key}), ...(range && {range}),
        ...(body && {"content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"})}});
  }
  async function ready(base) {
    const response = await fetch(base + "/ready", {...fetchOptions, signal: AbortSignal.timeout(2500)}).catch(() => null);
    if (!response) return null;
    await response.body?.cancel();
    return response.ok ? response.headers.get(regionHeader) : null;
  }
  async function connect(base, path, after) {
    const url = new URL(base + endpoint + path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, {handshakeTimeout: 6000});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const frames = on(socket, "message", {close: ["close"]});
    const closed = once(socket, "close").then(() => true, () => true);
    await once(socket, "open", {signal: AbortSignal.timeout(6500)});
    socket.send(JSON.stringify({type: "auth", token, after}));
    return {socket, closed, async frame(type) {
      for (;;) {
        const next = await Promise.race([frames.next(), delay(8000, null, {ref: false})]);
        if (!next || next.done) throw new Error("Gateway connection ended before " + type);
        const frame = JSON.parse(next.value[0].toString());
        if (frame.type === type) return frame;
      }
    }};
  }
  const itemPath = "/items/" + randomUUID();
  const notePath = "/notes/" + randomUUID();
  const file = Buffer.from("Content acknowledged before the regional gateway failed. " + randomUUID());
  const fileDigest = digest(file);
  const blobPath = "/blobs/" + fileDigest;
  async function checkAttachment(base, bytes, path, hash) {
    const response = await request(base, path, {range: "bytes=3-14"});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("etag"), '"' + hash + '"');
    assert.equal(response.headers.get("content-range"), "bytes 3-14/" + bytes.length);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(3, 15));
  }
  try {
    const [firstRegion, secondRegion, entryRegion] = await Promise.all([ready(primary), ready(secondary), ready(edge)]);
    assert.ok(firstRegion && secondRegion && firstRegion !== secondRegion, "Both distinct gateway regions must respond before starting");
    assert.equal(entryRegion, firstRegion, "The edge must start on the primary gateway");
    assert.equal((await request(edge, blobPath, {method: "PUT", body: file})).status, 200);
    const write = {method: "PUT", key: randomUUID(), body: {baseRevision: 0,
      data: {type: "book", title: "Regional failover canary", attachments: [{sha256: fileDigest}]}}};
    const before = await request(edge, itemPath, write);
    assert.equal(before.status, 200);
    assert.equal(before.headers.get(regionHeader), firstRegion);
    const original = await before.json();
    assert.deepEqual(await (await request(secondary, itemPath, write)).json(), original);
    await checkAttachment(secondary, file, blobPath, fileDigest);

    const events = await connect(edge, "/events", original.cursor);
    assert.equal((await events.frame("ready")).cursor, original.cursor);
    const notes = await connect(edge, notePath);
    assert.equal((await notes.frame("snapshot")).revision, 0);
    const document = new Y.Doc();
    const body = document.getText("body");
    body.insert(0, "Written before gateway loss");
    const noteUpdate = () => Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64");
    notes.socket.send(JSON.stringify({type: "update", update: noteUpdate()}));
    assert.equal((await notes.frame("ack")).revision, 1);

    if (failPrimary) await failPrimary();
    else announce("Take the primary region offline now and keep it offline until this drill finishes.");
    await eventually("waiting for the primary health probe to fail", performance.now() + outageWaitMs,
      async () => await ready(primary) === null);
    const lost = performance.now(), deadline = lost + maxRecoveryMs;
    const edit = {method: "PATCH", key: randomUUID(), body: {baseRevision: 1, fields: {title: "Updated through the surviving region"}}};
    const changed = await eventually("waiting for an acknowledged write through the surviving gateway", deadline, async () => {
      const response = await request(edge, itemPath, edit).catch(() => null);
      if (!response) return null;
      if ([502, 503, 504].includes(response.status)) { await response.body?.cancel(); return null; }
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(regionHeader), secondRegion);
      return response.json();
    });
    const recoveryMs = Math.round(performance.now() - lost);
    assert.ok(recoveryMs <= maxRecoveryMs, "Gateway write recovery exceeded the configured limit");
    assert.equal(BigInt(changed.cursor), BigInt(original.cursor) + 1n);
    assert.equal(await Promise.race([Promise.all([events.closed, notes.closed]).then(() => true),
      delay(Math.max(1, deadline - performance.now()), false, {ref: false})]), true, "Primary live connections did not close");

    assert.deepEqual(await (await request(edge, itemPath, write)).json(), original);
    assert.deepEqual(await (await request(edge, itemPath, edit)).json(), changed);
    await checkAttachment(edge, file, blobPath, fileDigest);
    const resumed = await connect(edge, "/events", original.cursor);
    assert.equal((await resumed.frame("ready")).cursor, original.cursor);
    const changes = await resumed.frame("changes");
    assert.equal(changes.cursor, changed.cursor);
    assert.deepEqual(changes.changes, [changed]);
    const resumedNote = await connect(edge, notePath);
    const snapshot = await resumedNote.frame("snapshot");
    assert.equal(snapshot.revision, 1);
    const recovered = new Y.Doc();
    Y.applyUpdate(recovered, Buffer.from(snapshot.snapshot, "base64"));
    assert.equal(recovered.getText("body").toString(), body.toString());
    async function uploadNote() {
      const result = await request(edge, notePath, {method: "PUT", body: {update: noteUpdate()}});
      assert.equal(result.status, 200);
      assert.equal(result.headers.get(regionHeader), secondRegion);
      return (await result.json()).revision;
    }
    assert.equal(await uploadNote(), 1);
    body.insert(body.length, " and continued in the surviving region");
    assert.equal(await uploadNote(), 2);
    const updatedNote = await resumedNote.frame("snapshot");
    assert.equal(updatedNote.revision, 2);
    assert.deepEqual(await (await request(secondary, notePath)).json(), {
      revision: updatedNote.revision, snapshot: updatedNote.snapshot
    });
    const next = Buffer.from("Object written while the primary gateway was down. " + randomUUID());
    const nextDigest = digest(next);
    const nextPath = "/blobs/" + nextDigest;
    assert.equal((await request(edge, nextPath, {method: "PUT", body: next})).status, 200);
    await checkAttachment(secondary, next, nextPath, nextDigest);

    const samples = [];
    for (let i = 0; i < 24; i++) {
      const started = performance.now();
      const response = await request(edge, itemPath);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(regionHeader), secondRegion);
      assert.equal((await response.json()).revision, changed.revision);
      samples.push(performance.now() - started);
    }
    assert.equal(await ready(primary), null, "Primary gateway returned before the probe ended");
    samples.sort((a, b) => a - b);
    return {primaryRegion: firstRegion, survivingRegion: secondRegion, recoveryMs,
      readP95Ms: Math.round(samples[Math.ceil(samples.length * 0.95) - 1]), readSamples: samples.length,
      acknowledgedReceiptsPreserved: 2, liveNoteRevisionsPreserved: 2, attachmentsVerified: 2};
  } finally { for (const socket of sockets) socket.terminate(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  try {
    const result = await regionalDrill({edge: env.METIS_REGION_EDGE_URL, primary: env.METIS_REGION_PRIMARY_URL,
      secondary: env.METIS_REGION_SECONDARY_URL, library: env.METIS_REGION_LIBRARY_ID, token: env.METIS_REGION_TOKEN,
      maxRecoveryMs: Number(env.METIS_REGION_MAX_RECOVERY_MS ?? 45000), outageWaitMs: Number(env.METIS_REGION_OUTAGE_WAIT_MS ?? 120000)});
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error("Regional drill failed", error.message);
    process.exitCode = 1;
  }
}
