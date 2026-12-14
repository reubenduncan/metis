import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once, on} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {readProbe, referenceCanary, regionHeader, verifyAttachmentRange} from "./read-continuity.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const p95 = samples => Math.round([...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]);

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
  maxRecoveryMs = 45000, outageWaitMs = 120000, collaborators = 4}) {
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
  if (!Number.isSafeInteger(collaborators) || collaborators < 2 || collaborators > 20) {
    throw new Error("Configure between 2 and 20 test collaborators");
  }
  const endpoint = "/v1/libraries/" + library;
  const sockets = new Set();
  const documents = new Set();
  const members = [];
  const stopReads = new AbortController();
  const phase = {};
  let probes, monitoring = [], readFailure;
  async function finishReadProbes() {
    stopReads.abort();
    await Promise.all(monitoring);
    if (probes) return {reference: probes.reference.report(), attachment: probes.attachment.report()};
  }
  const fetchOptions = {redirect: "error", cache: "no-store"};
  function request(base, path, {method = "GET", body, key, range, credential = token, signal = AbortSignal.timeout(8000)} = {}) {
    return fetch(base + endpoint + path, {...fetchOptions, method, signal,
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body), headers: {authorization: "Bearer " + credential,
        ...(key && {"idempotency-key": key}), ...(range && {range}),
        ...(body && {"content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"})}});
  }
  async function ready(base) {
    const response = await fetch(base + "/ready", {...fetchOptions, signal: AbortSignal.timeout(2500)}).catch(() => null);
    if (!response) return null;
    await response.body?.cancel();
    return response.ok ? response.headers.get(regionHeader) : null;
  }
  async function connect(base, path, {after, credential = token, deltas} = {}) {
    const url = new URL(base + endpoint + path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, {handshakeTimeout: 6000});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const frames = on(socket, "message", {close: ["close"]});
    const closed = once(socket, "close").then(() => true, () => true);
    await once(socket, "open", {signal: AbortSignal.timeout(6500)});
    socket.send(JSON.stringify({type: "auth", token: credential, after, deltas}));
    return {socket, closed, async frame(type) {
      const timeout = delay(8000, null, {ref: false});
      for (;;) {
        const next = await Promise.race([frames.next(), timeout]);
        if (!next || next.done) throw new Error("Gateway connection ended before " + type);
        const frame = JSON.parse(next.value[0].toString());
        if (!type || frame.type === type) return frame;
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
    verifyAttachmentRange(response, Buffer.from(await response.arrayBuffer()), bytes, hash);
    const complete = await request(base, path);
    assert.equal(complete.status, 200);
    assert.equal(digest(Buffer.from(await complete.arrayBuffer())), hash);
  }
  function newDocument(snapshot) {
    const document = new Y.Doc();
    documents.add(document);
    if (snapshot) Y.applyUpdate(document, Buffer.from(snapshot, "base64"));
    return document;
  }

  async function enrollEditors(region) {
    for (let index = 0; index < collaborators; index++) {
      const response = await request(edge, "/members", {method: "POST", body: {
        name: "Regional drill editor " + (index + 1), role: "editor", expiresAt: Date.now() + 600_000
      }});
      assert.equal(response.status, 201);
      assert.equal(response.headers.get(regionHeader), region);
      const {id, token: credential} = await response.json();
      assert.ok(id && credential);
      members.push({id, credential});
    }
  }

  function openEditors(noteRevision, originalText) {
    return Promise.all(members.map(async ({credential}) => {
      const connection = await connect(edge, notePath, {credential, deltas: true});
      const snapshot = await connection.frame("snapshot");
      assert.equal(snapshot.revision, noteRevision);
      const document = newDocument(snapshot.snapshot);
      const text = document.getText("body");
      assert.equal(text.toString(), originalText);
      return {connection, credential, document, text, revision: noteRevision};
    }));
  }

  function editNote(peer, tag) {
    const vector = Y.encodeStateVector(peer.document);
    peer.text.insert(peer.text.length, "\n" + tag);
    return Y.encodeStateAsUpdate(peer.document, vector);
  }

  async function activeCollaboration(region, itemRevision, noteRevision, originalText, offline) {
    const peers = await openEditors(noteRevision, originalText);
    const noteSamples = [], readSamples = [];
    let deltaFrames = 0;
    const rounds = 6;
    async function waitForUpdate(peer, revision, expectAck) {
      let acknowledged;
      while (peer.revision < revision || (expectAck && acknowledged === undefined)) {
        const frame = await peer.connection.frame();
        if (frame.type === "ack" && expectAck) acknowledged = frame.revision;
        else if (frame.type === "snapshot" || frame.type === "delta") {
          if (frame.type === "delta") {
            assert.equal(frame.baseRevision, peer.revision);
            deltaFrames++;
          }
          Y.applyUpdate(peer.document, Buffer.from(frame.update ?? frame.snapshot, "base64"));
          peer.revision = frame.revision;
        } else assert.fail("Unexpected collaboration frame " + frame.type);
      }
      return acknowledged;
    }
    async function httpEdit(peer, update) {
      const response = await request(edge, notePath, {credential: peer.credential, method: "PUT", body: {update}});
      assert.equal(response.status, 200, "A note update over HTTP failed after write recovery");
      assert.equal(response.headers.get(regionHeader), region);
      return (await response.json()).revision;
    }
    for (let round = 0; round < rounds; round++) {
      const start = performance.now();
      const revision = noteRevision + collaborators;
      const tags = peers.map((_, index) => round === 0 ? offline[index].tag : `[round ${round + 1}, editor ${index + 1}]`);
      const reads = Promise.all(peers.map(async ({credential}) => {
        const started = performance.now();
        const response = await request(edge, itemPath, {credential});
        assert.equal(response.status, 200, "A reference read failed during collaboration after write recovery");
        assert.equal(response.headers.get(regionHeader), region);
        assert.equal((await response.json()).revision, itemRevision);
        readSamples.push(performance.now() - started);
      }));
      const updates = Promise.all(peers.map(async (peer, index) => {
        const update = round === 0 ? offline[index].update : editNote(peer, tags[index]);
        if (round === 0) Y.applyUpdate(peer.document, update);
        const encoded = Buffer.from(update).toString("base64");
        if (index % 2 === 0) {
          const [acknowledged] = await Promise.all([httpEdit(peer, encoded), waitForUpdate(peer, revision, false)]);
          return acknowledged;
        }
        peer.connection.socket.send(JSON.stringify({type: "update", update: encoded}));
        return waitForUpdate(peer, revision, true);
      })).then(acks => {
        noteSamples.push(performance.now() - start);
        return acks;
      });
      const [acks] = await Promise.all([updates, reads]);
      assert.deepEqual(acks.sort((a, b) => a - b), peers.map((_, index) => noteRevision + index + 1));
      const expected = peers[0].text.toString();
      for (const peer of peers) assert.equal(peer.text.toString(), expected);
      for (const tag of tags) assert.equal(expected.split(tag).length - 1, 1);
      noteRevision = revision;
    }
    assert.ok(deltaFrames > 0, "No incremental note updates reached the recovered clients");
    const persisted = await request(secondary, notePath);
    assert.equal(persisted.status, 200);
    const snapshot = await persisted.json();
    assert.equal(snapshot.revision, noteRevision);
    assert.equal(newDocument(snapshot.snapshot).getText("body").toString(), peers[0].text.toString());
    return {collaborators, offlineEditsReplayed: offline.length, collaborativeEdits: rounds * collaborators,
      httpEdits: rounds * Math.ceil(collaborators / 2), websocketEdits: rounds * Math.floor(collaborators / 2), deltaFrames,
      concurrentReadP95Ms: p95(readSamples), concurrentReadSamples: readSamples.length, collaborationP95Ms: p95(noteSamples)};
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

    const events = await connect(edge, "/events", {after: original.cursor});
    assert.equal((await events.frame("ready")).cursor, original.cursor);
    const notes = await connect(edge, notePath);
    assert.equal((await notes.frame("snapshot")).revision, 0);
    const document = newDocument();
    const body = document.getText("body");
    body.insert(0, "Written before gateway loss\n" + "Shared field notes. ".repeat(3072));
    const noteUpdate = () => Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64");
    notes.socket.send(JSON.stringify({type: "update", update: noteUpdate()}));
    assert.equal((await notes.frame("ack")).revision, 1);
    await enrollEditors(firstRegion);
    const primaryEditors = await openEditors(1, body.toString());

    const edit = {method: "PATCH", key: randomUUID(), body: {baseRevision: original.revision,
      fields: {title: "Updated through the surviving region"}}};
    const originalRecord = {id: original.id, revision: original.revision, data: {...write.body.data, id: original.id}};
    const updatedRecord = {...originalRecord, revision: original.revision + 1, data: {...originalRecord.data, ...edit.body.fields}};
    const routes = {primary: firstRegion, secondary: secondRegion, phase};
    const reference = readProbe({...routes, name: "Reference read", status: 200,
      request: signal => request(edge, itemPath, {signal}), verify: referenceCanary(originalRecord, updatedRecord, phase)});
    const attachment = readProbe({...routes, name: "Attachment read", status: 206,
      request: signal => request(edge, blobPath, {range: "bytes=3-14", signal}),
      verify: (bytes, response) => verifyAttachmentRange(response, bytes, file, fileDigest)});
    probes = {reference, attachment};
    const allProbes = Object.values(probes);
    await Promise.all(allProbes.map(probe => probe.baseline(stopReads.signal)));
    monitoring = allProbes.map(probe => probe.run(stopReads.signal).catch(error => {
      readFailure ??= error;
      stopReads.abort();
    }));

    if (failPrimary) await failPrimary();
    else announce("Take the primary region offline now and keep it offline until this drill finishes.");
    await eventually("waiting for the primary health probe to fail", performance.now() + outageWaitMs, async () => {
      if (readFailure) throw readFailure;
      return await ready(primary) === null;
    });
    const lost = performance.now(), deadline = lost + maxRecoveryMs;
    phase.primaryLost = lost;
    const offline = primaryEditors.map((peer, index) => {
      const tag = `[offline editor ${index + 1}]`;
      return {tag, update: editNote(peer, tag)};
    });
    phase.writeStarted = performance.now();
    const changed = await eventually("waiting for an acknowledged write through the surviving gateway", deadline, async () => {
      if (readFailure) throw readFailure;
      const response = await request(edge, itemPath, edit).catch(() => null);
      if (!response) return null;
      if ([502, 503, 504].includes(response.status)) { await response.body?.cancel(); return null; }
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(regionHeader), secondRegion);
      return response.json();
    });
    phase.writeAcknowledged = performance.now();
    const recoveryMs = Math.round(phase.writeAcknowledged - lost);
    assert.ok(recoveryMs <= maxRecoveryMs, "Gateway write recovery exceeded the configured limit");
    assert.equal(BigInt(changed.cursor), BigInt(original.cursor) + 1n);
    const primaryClosed = Promise.all([events.closed, notes.closed, ...primaryEditors.map(peer => peer.connection.closed)]);
    assert.equal(await Promise.race([primaryClosed.then(() => true),
      delay(Math.max(1, deadline - performance.now()), false, {ref: false})]), true, "Primary live connections did not close");

    assert.deepEqual(await (await request(edge, itemPath, write)).json(), original);
    assert.deepEqual(await (await request(edge, itemPath, edit)).json(), changed);
    await checkAttachment(edge, file, blobPath, fileDigest);
    const resumed = await connect(edge, "/events", {after: original.cursor});
    assert.equal((await resumed.frame("ready")).cursor, original.cursor);
    const changes = await resumed.frame("changes");
    assert.equal(changes.cursor, changed.cursor);
    assert.deepEqual(changes.changes, [changed]);
    const resumedNote = await connect(edge, notePath);
    const snapshot = await resumedNote.frame("snapshot");
    assert.equal(snapshot.revision, 1);
    const recovered = newDocument(snapshot.snapshot);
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
    // Close the preflight feeds before running the independent editor workload.
    resumed.socket.close();
    resumedNote.socket.close();
    await Promise.all([resumed.closed, resumedNote.closed]);
    const collaboration = await activeCollaboration(secondRegion, changed.revision, updatedNote.revision, body.toString(), offline);
    assert.equal(await ready(primary), null, "Primary gateway returned before the probe ended");
    await eventually("waiting for post-recovery canary reads", performance.now() + 8000, () => {
      if (readFailure) throw readFailure;
      return allProbes.every(probe => probe.healthyAfterWrite());
    });
    const readContinuity = await finishReadProbes();
    if (readFailure) throw readFailure;
    return {primaryRegion: firstRegion, survivingRegion: secondRegion, recoveryMs, readContinuity,
      readP95Ms: p95(samples), readSamples: samples.length, ...collaboration,
      acknowledgedReceiptsPreserved: 2, liveNoteRevisionsPreserved: 2, attachmentsVerified: 2};
  } catch (error) {
    const readContinuity = await finishReadProbes();
    if (readContinuity && error instanceof Error) error.readContinuity = readContinuity;
    throw error;
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const document of documents) document.destroy();
    await Promise.allSettled(members.map(async ({id}) => {
      const response = await request(edge, "/members/" + id, {method: "DELETE"});
      await response.body?.cancel();
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  try {
    const result = await regionalDrill({edge: env.METIS_REGION_EDGE_URL, primary: env.METIS_REGION_PRIMARY_URL,
      secondary: env.METIS_REGION_SECONDARY_URL, library: env.METIS_REGION_LIBRARY_ID, token: env.METIS_REGION_TOKEN,
      maxRecoveryMs: Number(env.METIS_REGION_MAX_RECOVERY_MS ?? 45000), outageWaitMs: Number(env.METIS_REGION_OUTAGE_WAIT_MS ?? 120000),
      collaborators: Number(env.METIS_REGION_COLLABORATORS ?? 4)});
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error("Regional drill failed", error.message);
    if (error.readContinuity) console.error(JSON.stringify({readContinuity: error.readContinuity}));
    process.exitCode = 1;
  }
}
