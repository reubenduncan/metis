import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once, on} from "node:events";
import {readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {buildRevisionHeader, isBuildRevision} from "../../service/build-revision.mjs";
import {maxChangeWaitSeconds} from "../../service/changes.mjs";
import {regionalAttachmentProbe} from "./attachment-replicas.mjs";
import {regionalDependencyProbe} from "./dependencies.mjs";
import {openAgentProbe} from "./mcp-probe.mjs";
import {readProbe, referenceCanary, regionHeader, verifyAttachmentRange} from "./read-continuity.mjs";
import {regionalResearchProbe} from "./research-probe.mjs";
import {referenceTransferProbe} from "./transfer-probe.mjs";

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

export async function regionalDrill({edge, primary, secondary, library, token, failPrimary, restorePrimary, routePrimary,
  announce = console.log, maxRecoveryMs = 45000, outageWaitMs = 120000, restoreWaitMs = 180000, collaborators = 4,
  verifyMcp = false, verifyTransfers = false, verifyAttachmentReuse = false, verifyResearch = false, researchWaitMs = 120000,
  verifyBrowser = false, dependencies, attachmentReplicas, expectedBuildRevision}) {
  edge = gatewayUrl(edge);
  primary = gatewayUrl(primary);
  secondary = gatewayUrl(secondary);
  if (new Set([edge, primary, secondary]).size !== 3 ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(library ?? "") || !/^[0-9a-f]{64}$/.test(token ?? "")) {
    throw new Error("Use three distinct origins and a provisioned drill library with its owner token");
  }
  if (![maxRecoveryMs, outageWaitMs, restoreWaitMs].every(value => Number.isSafeInteger(value) && value >= 1000 && value <= 600000)) {
    throw new Error("Configure failover deadlines between 1 and 600 seconds");
  }
  if (verifyResearch && (!Number.isSafeInteger(researchWaitMs) || researchWaitMs < 1000 || researchWaitMs > 600000)) {
    throw new Error("Configure a research deadline between 1 and 600 seconds");
  }
  if ((restorePrimary || routePrimary) && (typeof restorePrimary !== "function" || typeof routePrimary !== "function")) {
    throw new Error("Configure separate restoration and routing steps to verify failback");
  }
  if (!Number.isSafeInteger(collaborators) || collaborators < 2 || collaborators > 20) {
    throw new Error("Configure between 2 and 20 test collaborators");
  }
  if (expectedBuildRevision !== undefined && !isBuildRevision(expectedBuildRevision)) {
    throw new Error("Configure the full Git commit SHA of the server candidate");
  }
  const endpoint = "/v1/libraries/" + library;
  const sockets = new Set();
  const documents = new Set();
  const members = [];
  const probeMembers = [];
  const agents = [];
  const httpWaits = new Set();
  const httpChanges = {};
  const httpNotes = {};
  const mcp = verifyMcp ? {} : null;
  const referenceTransfer = verifyTransfers ? {} : null;
  const attachmentReuse = verifyAttachmentReuse ? {} : null;
  const research = verifyResearch ? {} : null;
  const browserReader = verifyBrowser ? {} : null;
  let agentMember, changeReader, transferProbe, researchProbe, reader;
  const stopReads = new AbortController();
  const phase = {};
  let probes, monitoring = [], readFailure, preOutageCollaboration;
  async function finishReadProbes() {
    stopReads.abort();
    await Promise.all(monitoring);
    if (probes) return {reference: probes.reference.report(), attachment: probes.attachment.report()};
  }
  async function checkCanaryReads(region, since, stage) {
    await eventually(`waiting for canary reads ${stage}`, performance.now() + 8000, () => {
      if (readFailure) throw readFailure;
      return Object.values(probes).every(probe => probe.healthySince(region, since));
    });
  }
  async function verifyCopies(stage, files, failedRegion, deadline, description) {
    if (!attachmentReplicas) return;
    await eventually(description, deadline, () => {
      if (readFailure) throw readFailure;
      return attachmentReplicas.verify(stage, library, files, failedRegion);
    });
  }
  function waitForResearch(description, check) {
    return eventually(description, performance.now() + researchWaitMs, () => {
      if (readFailure) throw readFailure;
      return check();
    });
  }
  const fetchOptions = {redirect: "error", cache: "no-store"};
  const itemPath = "/items/" + randomUUID();
  const notePath = "/notes/" + randomUUID();
  function send(base, path, {method = "GET", body, key, range, media, filename, credential = token,
    signal = AbortSignal.timeout(8000)} = {}) {
    return fetch(base + endpoint + path, {...fetchOptions, method, signal,
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body), headers: {authorization: "Bearer " + credential,
        ...(key && {"idempotency-key": key}), ...(range && {range}),
        ...(filename && {"x-metis-filename": encodeURIComponent(filename)}),
        ...(body && {"content-type": media ?? (Buffer.isBuffer(body) ? "application/octet-stream" : "application/json")})}});
  }

  function verifyBuild(seen, origin) {
    if (expectedBuildRevision === undefined) return;
    assert.equal(seen, expectedBuildRevision, `${origin} reported ${isBuildRevision(seen) ? seen : "no valid build revision"}` +
      ` while testing ${expectedBuildRevision}`);
  }

  async function checked(response, origin) {
    try {
      if (response?.ok) verifyBuild(response.headers.get(buildRevisionHeader), origin);
      return response;
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  }

  async function request(base, path, options) {
    return checked(await send(base, path, options), base);
  }

  function changeWaitPath(after) {
    return "/changes?" + new URLSearchParams({after, wait: String(maxChangeWaitSeconds)});
  }

  function noteWaitPath(revision, document) {
    const query = new URLSearchParams({after: String(revision), wait: String(maxChangeWaitSeconds)});
    if (document) query.set("vector", Buffer.from(Y.encodeStateVector(document)).toString("base64url"));
    return notePath + "/changes?" + query;
  }

  async function httpPage(base, region, path, signal, label) {
    const response = await checked(await send(base, path, {credential: changeReader.credential, signal})
      .catch(() => null), base);
    if (!response) return {interruption: "connection closed", completedAt: performance.now()};
    if (!response.ok) {
      await response.body?.cancel();
      assert.ok([429, 502, 503, 504].includes(response.status), `${label} returned ${response.status}`);
      return {interruption: "HTTP " + response.status, completedAt: performance.now()};
    }
    const body = response.status === 204 ? null : await response.json();
    assert.equal(response.headers.get(regionHeader), region, label + " did not reach the expected region " + region);
    return {body, completedAt: performance.now()};
  }

  function waitForHttpPage(base, region, path, label, {repeatIdle = false} = {}) {
    const controller = new AbortController();
    httpWaits.add(controller);
    const pending = (async () => {
      for (;;) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((maxChangeWaitSeconds + 8) * 1000)]);
        const page = await httpPage(base, region, path, signal, label);
        if (!repeatIdle || controller.signal.aborted || page.interruption || (page.body && page.body.changes?.length !== 0)) return page;
      }
    })().finally(() => httpWaits.delete(controller));
    void pending.catch(() => {});
    return pending;
  }

  function waitForHttpChanges(base, region, after, options) {
    return waitForHttpPage(base, region, changeWaitPath(after), "HTTP change wait", options);
  }

  async function confirmHttpWait(pending, label = "HTTP change wait") {
    const stillWaiting = Symbol();
    const result = await Promise.race([pending, delay(350, stillWaiting, {ref: false})]);
    assert.ok(result === stillWaiting, label + " returned before the next write or gateway outage");
  }

  async function readWriteReceipt(base, region, key, options) {
    const response = await request(base, "/receipts/" + key, options);
    const reached = response.headers.get(regionHeader);
    if (response.status !== 200 || reached !== region) await response.body?.cancel();
    assert.equal(response.status, 200, "Could not recover the write receipt in region " + region);
    assert.equal(reached, region, "Write receipt did not reach the expected region " + region);
    return response.json();
  }

  async function ready(base) {
    const response = await fetch(base + "/ready", {...fetchOptions, signal: AbortSignal.timeout(2500)}).catch(() => null);
    if (!response) return null;
    await response.body?.cancel();
    if (response.ok) verifyBuild(response.headers.get(buildRevisionHeader), base);
    return response.ok ? response.headers.get(regionHeader) : null;
  }
  async function connect(base, path, {region, after, credential = token, deltas}) {
    const url = new URL(base + endpoint + path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, {handshakeTimeout: 6000});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const frames = on(socket, "message", {close: ["close"]});
    const closed = once(socket, "close").then(() => true, () => true);
    let headers;
    socket.once("upgrade", response => { headers = response.headers; });
    await once(socket, "open", {signal: AbortSignal.timeout(6500)});
    try {
      verifyBuild(headers[buildRevisionHeader], "WebSocket " + url.href);
      if (expectedBuildRevision !== undefined || headers[regionHeader] !== undefined) {
        assert.equal(headers[regionHeader], region, "WebSocket did not reach the expected region " + region);
      }
    } catch (error) {
      socket.terminate();
      throw error;
    }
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
  const file = Buffer.from("Content acknowledged before the regional gateway failed. " + randomUUID());
  const fileDigest = digest(file);
  const blobPath = "/blobs/" + fileDigest;
  const baselineFile = {digest: fileDigest, size: file.length};
  const next = Buffer.from("Object written while the primary gateway was down. " + randomUUID());
  const nextDigest = digest(next);
  const nextPath = "/blobs/" + nextDigest;
  const outageFile = {digest: nextDigest, size: next.length};
  async function checkAttachment(base, bytes, path, hash, region) {
    const response = await request(base, path, {range: "bytes=3-14"});
    verifyAttachmentRange(response, Buffer.from(await response.arrayBuffer()), bytes, hash);
    assert.equal(response.headers.get(regionHeader), region, "Attachment range did not reach the expected region " + region);
    const complete = await request(base, path);
    assert.equal(complete.status, 200);
    assert.equal(digest(Buffer.from(await complete.arrayBuffer())), hash);
    assert.equal(complete.headers.get(regionHeader), region, "Attachment download did not reach the expected region " + region);
  }
  async function checkReuse(stage, origin, region, files, reused = true) {
    if (!attachmentReuse) return;
    const checks = attachmentReuse[stage] ??= [];
    for (const {digest, size} of files) {
      const response = await request(origin, `/blobs/${digest}/reuse`, {method: "POST", body: {size}});
      const reached = response.headers.get(regionHeader);
      if (response.status !== 200 || reached !== region) await response.body?.cancel();
      assert.equal(response.status, 200, `Could not verify attachment reuse in region ${region} during ${stage}`);
      assert.equal(reached, region, "Attachment reuse did not reach the expected region " + region);
      const receipt = await response.json();
      assert.deepEqual(receipt, {digest, size, reused}, `Unexpected attachment reuse result during ${stage}`);
      checks.push({region, ...receipt});
    }
  }
  function newDocument(snapshot) {
    const document = new Y.Doc();
    documents.add(document);
    if (snapshot) Y.applyUpdate(document, Buffer.from(snapshot, "base64"));
    return document;
  }

  function verifyNoteDelta(frame, checkpoint, revision, text) {
    assert.equal(frame?.type, "delta", "HTTP note wait did not return an incremental update");
    assert.equal(frame.baseRevision, checkpoint.revision);
    assert.equal(frame.revision, revision);
    const update = Buffer.from(frame.update, "base64");
    assert.ok(update.length < Buffer.from(checkpoint.snapshot, "base64").length, "HTTP note delta was larger than its base snapshot");
    const document = newDocument(checkpoint.snapshot);
    Y.applyUpdate(document, update);
    assert.equal(document.getText("body").toString(), text, "HTTP note delta did not reproduce the edited state");
  }

  async function issueCredential(name, role, region, lifetimeMs) {
    const response = await request(edge, "/members", {method: "POST", body: {
      name, role, expiresAt: Date.now() + lifetimeMs
    }});
    assert.equal(response.status, 201);
    assert.equal(response.headers.get(regionHeader), region);
    const {id, token: credential} = await response.json();
    assert.ok(id && credential);
    return {id, credential};
  }

  async function issueEditor(name, region, lifetimeMs = 600_000) {
    const member = await issueCredential(name, "editor", region, lifetimeMs);
    members.push(member);
    return member.credential;
  }

  async function openAgent(region, deadline = performance.now() + 8000) {
    const agent = await openAgentProbe({edge, library, credential: agentMember.credential, region, deadline, verifyBuild});
    agents.push(agent);
    return agent;
  }

  function openEditors(gateways, noteRevision, originalText) {
    return Promise.all(members.map(async ({credential}, index) => {
      const gateway = gateways[index % gateways.length];
      const connection = await connect(gateway.origin, notePath, {region: gateway.region, credential, deltas: true});
      const snapshot = await connection.frame("snapshot");
      assert.equal(snapshot.revision, noteRevision);
      const document = newDocument(snapshot.snapshot);
      const text = document.getText("body");
      assert.equal(text.toString(), originalText);
      return {gateway, connection, credential, document, text, revision: noteRevision};
    }));
  }

  function editNote(peer, tag) {
    const vector = Y.encodeStateVector(peer.document);
    peer.text.insert(peer.text.length, "\n" + tag);
    return Y.encodeStateAsUpdate(peer.document, vector);
  }

  async function activeCollaboration({gateways, checkGateways = gateways, itemRevision, noteRevision, originalText, offline, phase}) {
    const peers = await openEditors(gateways, noteRevision, originalText);
    const noteSamples = [];
    const traffic = new Map(gateways.map(({region}) => [region, {reads: [], httpEdits: 0, websocketEdits: 0}]));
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
      const response = await request(peer.gateway.origin, notePath, {credential: peer.credential, method: "PUT", body: {update}});
      assert.equal(response.status, 200, "A note update over HTTP failed during " + phase);
      assert.equal(response.headers.get(regionHeader), peer.gateway.region);
      return (await response.json()).revision;
    }
    try {
      for (let round = 0; round < rounds; round++) {
        const start = performance.now();
        const revision = noteRevision + collaborators;
        const replay = round === 0 ? offline : null;
        const tags = peers.map((_, index) => replay ? replay[index].tag : `[${phase}, round ${round + 1}, editor ${index + 1}]`);
        const reads = Promise.all(peers.map(async ({gateway, credential}) => {
          const started = performance.now();
          const response = await request(gateway.origin, itemPath, {credential});
          assert.equal(response.status, 200, "A reference read failed during " + phase);
          assert.equal(response.headers.get(regionHeader), gateway.region);
          assert.equal((await response.json()).revision, itemRevision);
          traffic.get(gateway.region).reads.push(performance.now() - started);
        }));
        const updates = Promise.all(peers.map(async (peer, index) => {
          const update = replay ? replay[index].update : editNote(peer, tags[index]);
          if (replay) Y.applyUpdate(peer.document, update);
          const encoded = Buffer.from(update).toString("base64");
          const regional = traffic.get(peer.gateway.region);
          if ((index + round) % 2 === 0) {
            const [acknowledged] = await Promise.all([httpEdit(peer, encoded), waitForUpdate(peer, revision, false)]);
            regional.httpEdits++;
            return acknowledged;
          }
          peer.connection.socket.send(JSON.stringify({type: "update", update: encoded}));
          const acknowledged = await waitForUpdate(peer, revision, true);
          regional.websocketEdits++;
          return acknowledged;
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
      assert.ok(deltaFrames > 0, "No incremental note updates reached the clients during " + phase);
      const [snapshot, ...replicas] = await Promise.all(checkGateways.map(async ({origin, region}) => {
        const persisted = await request(origin, notePath);
        assert.equal(persisted.status, 200);
        assert.equal(persisted.headers.get(regionHeader), region);
        return persisted.json();
      }));
      assert.equal(snapshot.revision, noteRevision);
      assert.equal(newDocument(snapshot.snapshot).getText("body").toString(), peers[0].text.toString());
      for (const replica of replicas) assert.deepEqual(replica, snapshot);
      const reads = [...traffic.values()].flatMap(({reads}) => reads);
      const regions = gateways.map(({region}) => {
        const {reads, httpEdits, websocketEdits} = traffic.get(region);
        return {region, editors: peers.filter(peer => peer.gateway.region === region).length,
          httpEdits, websocketEdits, readSamples: reads.length, readP95Ms: p95(reads)};
      });
      return {snapshot, measurements: {collaborators, offlineEditsReplayed: offline?.length ?? 0,
        collaborativeEdits: rounds * collaborators, httpEdits: regions.reduce((sum, region) => sum + region.httpEdits, 0),
        websocketEdits: regions.reduce((sum, region) => sum + region.websocketEdits, 0),
        deltaFrames, concurrentReadP95Ms: p95(reads), concurrentReadSamples: reads.length, collaborationP95Ms: p95(noteSamples), regions}};
    } finally {
      for (const {connection} of peers) connection.socket.terminate();
      await Promise.all(peers.map(({connection}) => connection.closed));
    }
  }

  async function verifyFailback({firstRegion, secondRegion, expectedRecord, expectedNote, receipts, resumeCursor, duringFile}) {
    const departedMember = members[0];
    const revoked = await request(edge, "/members/" + departedMember.id, {method: "DELETE"});
    assert.equal(revoked.status, 200);
    assert.equal(revoked.headers.get(regionHeader), secondRegion);
    await revoked.body?.cancel();
    const credential = await issueEditor("Regional drill failback editor", secondRegion, 2 * restoreWaitMs + 120_000);

    const restoreStarted = performance.now();
    const returningOrigin = gatewayUrl(await restorePrimary() ?? primary);
    assert.ok(returningOrigin !== edge && returningOrigin !== secondary, "Use the returning gateway's direct origin for failback verification");
    await eventually("waiting for the returning gateway to become ready", restoreStarted + restoreWaitMs, async () => {
      if (readFailure) throw readFailure;
      const [returning, routed] = await Promise.all([ready(returningOrigin), ready(edge)]);
      assert.equal(routed, secondRegion, "The edge must stay on the surviving gateway until the returning gateway is verified");
      return returning === firstRegion && (!dependencies || await dependencies.restored());
    });

    async function readReturning(path, options) {
      const response = await request(returningOrigin, path, options);
      assert.equal(response.status, 200, "The returning gateway could not serve " + path);
      assert.equal(response.headers.get(regionHeader), firstRegion);
      return response.json();
    }
    assert.deepEqual(await readReturning(itemPath, {credential}), expectedRecord);
    const denied = await request(returningOrigin, itemPath, {credential: departedMember.credential});
    assert.equal(denied.status, 401, "The returning gateway accepted a credential revoked during the outage");
    await denied.body?.cancel();
    assert.deepEqual(await readReturning(notePath, {credential}), expectedNote);
    for (const [operation, receipt] of receipts) {
      assert.deepEqual(await readWriteReceipt(returningOrigin, firstRegion, operation.key, {credential}), receipt);
      assert.deepEqual(await readReturning(itemPath, operation), receipt);
    }
    await checkAttachment(returningOrigin, file, blobPath, fileDigest, firstRegion);
    await checkAttachment(returningOrigin, duringFile.bytes, duringFile.path, duringFile.hash, firstRegion);
    const restoredFiles = [baselineFile, {digest: duringFile.hash, size: duringFile.bytes.length}];
    if (transferProbe) restoredFiles.push(transferProbe.attachment);
    await verifyCopies("restored", restoredFiles, firstRegion,
      restoreStarted + restoreWaitMs, "waiting for every restored attachment replica to verify");
    if (transferProbe) {
      await transferProbe.verify(returningOrigin, firstRegion);
      referenceTransfer.verifiedOnReturningGateway = true;
    }
    if (researchProbe) {
      await researchProbe.verify(returningOrigin, firstRegion);
      research.verifiedOnReturningGateway = true;
    }
    await checkReuse("returning", returningOrigin, firstRegion, restoredFiles);
    assert.equal(await ready(edge), secondRegion, "The edge switched before the returning gateway was verified");
    const verifiedRestoreMs = Math.round(performance.now() - restoreStarted);

    const survivingEvents = await connect(secondary, "/events", {region: secondRegion, after: resumeCursor, credential});
    assert.equal((await survivingEvents.frame("ready")).cursor, resumeCursor);
    const survivingNote = await connect(secondary, notePath, {region: secondRegion, credential});
    const checkpoint = await survivingNote.frame("snapshot");
    assert.deepEqual(checkpoint, {type: "snapshot", ...expectedNote});
    await checkCanaryReads(secondRegion, phase.writeAcknowledged, "before failback");
    phase.returningRegion = firstRegion;
    const routeStarted = phase.routeStarted = performance.now();
    await routePrimary();
    await eventually("waiting for the edge to route back to the returning gateway", routeStarted + restoreWaitMs, async () => {
      if (readFailure) throw readFailure;
      return await ready(edge) === firstRegion;
    });
    phase.routeConfirmed = performance.now();
    const edgeSwitchMs = Math.round(phase.routeConfirmed - routeStarted);

    const returnedAgent = mcp && await openAgent(firstRegion);
    if (returnedAgent) assert.equal(returnedAgent.cursor, resumeCursor);
    const survivingWait = waitForHttpChanges(secondary, secondRegion, resumeCursor);
    await confirmHttpWait(survivingWait);
    const write = {method: "PATCH", key: randomUUID(), credential, body: {baseRevision: expectedRecord.revision,
      fields: {title: "Updated after the original gateway returned"}}};
    phase.returning = {record: {...expectedRecord, revision: expectedRecord.revision + 1,
      data: {...expectedRecord.data, ...write.body.fields}}};
    const writeStarted = performance.now();
    const response = await request(edge, itemPath, write);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(regionHeader), firstRegion);
    const receipt = await response.json();
    assert.equal(receipt.revision, phase.returning.record.revision);
    phase.returning.acknowledged = performance.now();
    if (returnedAgent) {
      mcp.failbackNotificationMs = await returnedAgent.notificationMs(writeStarted);
      assert.deepEqual(await returnedAgent.replay(resumeCursor), [receipt]);
    }
    const published = await survivingEvents.frame("changes");
    assert.equal(published.cursor, receipt.cursor);
    assert.deepEqual(published.changes, [receipt]);
    const waited = await survivingWait;
    assert.deepEqual(waited.body?.changes, [receipt], "The survivor's HTTP wait missed the returning gateway's write");
    httpChanges.failbackNotificationMs = Math.round(waited.completedAt - writeStarted);
    assert.deepEqual(await readWriteReceipt(secondary, secondRegion, write.key, {credential}), receipt);
    const [outageWrite, outageReceipt] = receipts.at(-1);
    assert.deepEqual(await readWriteReceipt(edge, firstRegion, outageWrite.key, {credential}), outageReceipt);
    assert.deepEqual(await (await request(secondary, itemPath, write)).json(), receipt);

    const returnedNote = await connect(edge, notePath, {region: firstRegion, credential});
    const initialNote = await returnedNote.frame("snapshot");
    assert.deepEqual(initialNote, {type: "snapshot", ...expectedNote});
    const document = newDocument(initialNote.snapshot);
    const path = noteWaitPath(initialNote.revision, document);
    const noteWaits = [waitForHttpPage(edge, firstRegion, path, "HTTP note wait"),
      waitForHttpPage(secondary, secondRegion, path, "HTTP note wait")];
    await Promise.all(noteWaits.map(wait => confirmHttpWait(wait, "HTTP note wait")));
    const note = document.getText("body");
    note.insert(note.length, "\nContinued after failback");
    const noteStarted = performance.now();
    returnedNote.socket.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64")}));
    const ack = await returnedNote.frame("ack");
    assert.equal(ack.revision, expectedNote.revision + 1);
    const propagated = await survivingNote.frame("snapshot");
    assert.equal(propagated.revision, ack.revision);
    assert.equal(newDocument(propagated.snapshot).getText("body").toString(), note.toString());
    const delivered = await Promise.all(noteWaits);
    for (const result of delivered) verifyNoteDelta(result.body, initialNote, ack.revision, note.toString());
    httpNotes.failbackDeliveries = delivered.length;
    httpNotes.failbackNotificationMs = Math.round(Math.max(...delivered.map(result => result.completedAt)) - noteStarted);
    if (transferProbe) {
      await transferProbe.verify(edge, firstRegion);
      referenceTransfer.verifiedAfterFailback = true;
    }
    if (researchProbe) {
      await researchProbe.verify(edge, firstRegion);
      research.verifiedAfterFailback = true;
    }
    await checkReuse("failback", edge, firstRegion, restoredFiles);
    await checkCanaryReads(firstRegion, phase.returning.acknowledged, "after the failback edit");
    if (reader) browserReader.failback = await reader.failback(firstRegion, performance.now() + maxRecoveryMs);
    return {verifiedRestoreMs, edgeSwitchMs, receiptsVerified: receipts.length, receiptLookupsVerified: receipts.length + 2,
      attachmentsVerified: restoredFiles.length,
      credentialChangesVerified: 2, noteRevision: ack.revision, crossGatewayUpdatesVerified: true};
  }
  try {
    const [firstRegion, secondRegion, entryRegion] = await Promise.all([ready(primary), ready(secondary), ready(edge)]);
    assert.ok(firstRegion && secondRegion && firstRegion !== secondRegion, "Both distinct gateway regions must respond before starting");
    assert.equal(entryRegion, firstRegion, "The edge must start on the primary gateway");
    assert.equal((await request(edge, blobPath, {method: "PUT", body: file})).status, 200);
    await checkReuse("baseline", edge, firstRegion, [baselineFile]);
    await checkReuse("baseline", edge, firstRegion, [outageFile], false);
    const probeLifetime = outageWaitMs + maxRecoveryMs + 2 * restoreWaitMs + (verifyResearch ? 3 * researchWaitMs : 0) + 240_000;
    if (referenceTransfer) {
      const capture = await issueCredential("Regional drill browser capture", "capture", firstRegion, probeLifetime);
      probeMembers.push(capture);
      transferProbe = await referenceTransferProbe({request, checkAttachment, credential: capture.credential});
      await transferProbe.seed(edge, firstRegion);
      referenceTransfer.capturedBeforeOutage = true;
    }
    if (research) {
      const reader = await issueCredential("Regional drill research reader", "reader", firstRegion, probeLifetime);
      probeMembers.push(reader);
      researchProbe = await regionalResearchProbe({request, checkAttachment, waitFor: waitForResearch, credential: reader.credential});
      research.attachment = researchProbe.attachment;
      await researchProbe.seed(edge, firstRegion);
      research.baseline = (await researchProbe.run(edge, firstRegion)).details;
      await researchProbe.verify(edge, firstRegion);
      research.verifiedBeforeOutage = true;
    }
    if (browserReader) {
      const member = await issueCredential("Regional drill browser reader", "reader", firstRegion, probeLifetime);
      probeMembers.push(member);
      const {browserReaderProbe} = await import("./browser-reader.mjs");
      reader = await browserReaderProbe({edge, library, request, credential: member.credential, region: firstRegion,
        buildRevision: expectedBuildRevision,
        waitForIndex: check => eventually("waiting for the browser fixture's PDF index", performance.now() + maxRecoveryMs, check)});
      browserReader.baselineRegion = firstRegion;
    }
    if (mcp) {
      agentMember = await issueCredential("Regional MCP drill reader", "reader", firstRegion, probeLifetime);
      probeMembers.push(agentMember);
    }
    changeReader = await issueCredential("Regional HTTP change drill reader", "reader", firstRegion, probeLifetime);
    probeMembers.push(changeReader);
    const primaryAgent = mcp && await openAgent(firstRegion);
    const head = await request(edge, "/changes/head", {credential: changeReader.credential});
    assert.equal(head.status, 200);
    assert.equal(head.headers.get(regionHeader), firstRegion);
    const {cursor: initialCursor} = await head.json();
    const primaryWait = waitForHttpChanges(edge, firstRegion, initialCursor);
    await confirmHttpWait(primaryWait);
    const write = {method: "PUT", key: randomUUID(), body: {baseRevision: 0,
      data: {type: "book", title: "Regional failover canary", attachments: [{sha256: fileDigest}]}}};
    const writeStarted = performance.now();
    const before = await request(edge, itemPath, write);
    assert.equal(before.status, 200);
    assert.equal(before.headers.get(regionHeader), firstRegion);
    const original = await before.json();
    const initialChanges = await primaryWait;
    assert.deepEqual(initialChanges.body?.changes, [original], "The primary did not deliver the first receipt to its HTTP waiter");
    httpChanges.primaryNotificationMs = Math.round(initialChanges.completedAt - writeStarted);
    if (primaryAgent) {
      mcp.primaryNotificationMs = await primaryAgent.notificationMs(writeStarted);
      assert.deepEqual(await primaryAgent.replay(primaryAgent.cursor), [original]);
    }
    assert.deepEqual(await readWriteReceipt(secondary, secondRegion, write.key), original);
    assert.deepEqual(await (await request(secondary, itemPath, write)).json(), original);
    await checkAttachment(secondary, file, blobPath, fileDigest, secondRegion);

    const events = await connect(edge, "/events", {region: firstRegion, after: original.cursor});
    assert.equal((await events.frame("ready")).cursor, original.cursor);
    const seeded = await connect(edge, notePath, {region: firstRegion});
    assert.equal((await seeded.frame("snapshot")).revision, 0);
    const document = newDocument();
    const body = document.getText("body");
    body.insert(0, "Written before gateway loss\n" + "Shared field notes. ".repeat(3072));
    const noteUpdate = () => Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64");
    const primaryNoteWait = waitForHttpPage(edge, firstRegion, noteWaitPath(0), "HTTP note wait");
    await confirmHttpWait(primaryNoteWait, "HTTP note wait");
    const noteStarted = performance.now();
    seeded.socket.send(JSON.stringify({type: "update", update: noteUpdate()}));
    assert.equal((await seeded.frame("ack")).revision, 1);
    const initialNotePage = await primaryNoteWait;
    assert.equal(initialNotePage.body?.type, "snapshot", "The primary did not deliver the first note to its HTTP waiter");
    assert.equal(initialNotePage.body.revision, 1);
    assert.equal(newDocument(initialNotePage.body.snapshot).getText("body").toString(), body.toString());
    httpNotes.primaryNotificationMs = Math.round(initialNotePage.completedAt - noteStarted);
    seeded.socket.terminate();
    await seeded.closed;
    const editorLifetime = Math.max(600_000, outageWaitMs + maxRecoveryMs + (verifyResearch ? researchWaitMs : 0) + 180_000);
    for (let index = 0; index < collaborators; index++) await issueEditor("Regional drill editor " + (index + 1), firstRegion, editorLifetime);
    const beforeOutage = await activeCollaboration({gateways: [{origin: primary, region: firstRegion}, {origin: secondary, region: secondRegion}],
      itemRevision: original.revision, noteRevision: 1, originalText: body.toString(), phase: "before outage"});
    Y.applyUpdate(document, Buffer.from(beforeOutage.snapshot.snapshot, "base64"));
    const baselineRevision = beforeOutage.snapshot.revision;
    preOutageCollaboration = beforeOutage.measurements;
    const notes = await connect(edge, notePath, {region: firstRegion});
    assert.deepEqual(await notes.frame("snapshot"), {type: "snapshot", ...beforeOutage.snapshot});
    const primaryEditors = await openEditors([{origin: edge, region: firstRegion}], baselineRevision, body.toString());

    const edit = {method: "PATCH", key: randomUUID(), body: {baseRevision: original.revision,
      fields: {title: "Updated through the surviving region"}}};
    const originalRecord = {id: original.id, revision: original.revision, data: {...write.body.data, id: original.id}};
    const updatedRecord = {...originalRecord, revision: original.revision + 1, data: {...originalRecord.data, ...edit.body.fields}};
    const routes = {primary: firstRegion, secondary: secondRegion, phase};
    const checkReference = referenceCanary(originalRecord, updatedRecord, phase);
    const reference = readProbe({...routes, name: "Reference read", status: 200,
      request: signal => send(edge, itemPath, {signal}), verify: (bytes, response, started) => {
        verifyBuild(response.headers.get(buildRevisionHeader), edge);
        checkReference(bytes, response, started);
      }});
    const attachment = readProbe({...routes, name: "Attachment read", status: 206,
      request: signal => send(edge, blobPath, {range: "bytes=3-14", signal}), verify: (bytes, response) => {
        verifyBuild(response.headers.get(buildRevisionHeader), edge);
        verifyAttachmentRange(response, bytes, file, fileDigest);
      }});
    probes = {reference, attachment};
    const allProbes = Object.values(probes);
    await Promise.all(allProbes.map(probe => probe.baseline(stopReads.signal)));
    monitoring = allProbes.map(probe => probe.run(stopReads.signal).catch(error => {
      readFailure ??= error;
      stopReads.abort();
    }));

    await dependencies?.baseline(firstRegion);
    await verifyCopies("baseline", [baselineFile], firstRegion, performance.now() + maxRecoveryMs,
      "verifying the baseline attachment on every replica");
    const departingWait = waitForHttpChanges(primary, firstRegion, original.cursor, {repeatIdle: true});
    const baselineNotePath = noteWaitPath(baselineRevision, document);
    const departingNoteWait = waitForHttpPage(primary, firstRegion, baselineNotePath, "HTTP note wait", {repeatIdle: true});
    await Promise.all([confirmHttpWait(departingWait), confirmHttpWait(departingNoteWait, "HTTP note wait")]);
    const outageStarted = performance.now();
    if (failPrimary) await failPrimary();
    else announce(restorePrimary ? "Take the primary region offline now and wait for the restoration prompt."
      : "Take the primary region offline now and keep it offline until this drill finishes.");
    await eventually("waiting for the primary health probe to fail", performance.now() + outageWaitMs, async () => {
      if (readFailure) throw readFailure;
      return await ready(primary) === null;
    });
    const lost = performance.now(), deadline = lost + maxRecoveryMs;
    phase.primaryLost = lost;
    const browserRecovery = reader?.recover(secondRegion, deadline);
    void browserRecovery?.catch(() => {});
    const offline = primaryEditors.map((peer, index) => {
      const tag = `[offline editor ${index + 1}]`;
      return {tag, update: editNote(peer, tag)};
    });
    phase.writeStarted = performance.now();
    await eventually("waiting for an acknowledged write through the surviving gateway", deadline, async () => {
      if (readFailure) throw readFailure;
      const response = await checked(await send(edge, itemPath, edit).catch(() => null), edge);
      if (!response) return null;
      if ([502, 503, 504].includes(response.status)) { await response.body?.cancel(); return null; }
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(regionHeader), secondRegion);
      // Recover from the original key as a client would after losing the write response body.
      await response.body?.cancel().catch(() => {});
      return true;
    });
    phase.writeAcknowledged = performance.now();
    const recoveryMs = Math.round(phase.writeAcknowledged - lost);
    assert.ok(recoveryMs <= maxRecoveryMs, "Gateway write recovery exceeded the configured limit");
    const changed = await readWriteReceipt(edge, secondRegion, edit.key, {
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())))
    });
    const receiptRecoveryMs = Math.round(performance.now() - lost);
    assert.ok(receiptRecoveryMs <= maxRecoveryMs, "Write receipt recovery exceeded the configured limit");
    assert.deepEqual(changed, {id: original.id, revision: updatedRecord.revision, cursor: String(BigInt(original.cursor) + 1n)});
    const primaryClosed = Promise.all([events.closed, notes.closed, ...primaryEditors.map(peer => peer.connection.closed),
      primaryAgent?.closed.then(closed => assert.ok(closed >= outageStarted, "The MCP stream closed before the outage"))]);
    assert.equal(await Promise.race([primaryClosed.then(() => true),
      delay(Math.max(1, deadline - performance.now()), false, {ref: false})]), true, "Primary live connections did not close");
    const interrupted = await Promise.race([Promise.all([departingWait, departingNoteWait]),
      delay(Math.max(1, deadline - performance.now()), null, {ref: false})]);
    assert.ok(interrupted?.every(page => page.interruption && page.completedAt >= outageStarted),
      "The primary HTTP change and note waits did not both end during the outage");
    httpChanges.interruption = interrupted[0].interruption;
    httpNotes.interruption = interrupted[1].interruption;
    const recoveredWait = await eventually("replaying the interrupted HTTP change wait", deadline, async () => {
      if (readFailure) throw readFailure;
      const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
      const page = await httpPage(edge, secondRegion, changeWaitPath(original.cursor), signal, "HTTP change wait");
      return page.body ? page : null;
    });
    assert.deepEqual(recoveredWait.body.changes, [changed], "The HTTP wait did not replay the exact missed receipt");
    httpChanges.replayedReceipts = recoveredWait.body.changes.length;
    httpChanges.recoveryMs = Math.round(recoveredWait.completedAt - lost);
    assert.ok(httpChanges.recoveryMs <= maxRecoveryMs, "HTTP change replay exceeded the configured limit");

    if (mcp) {
      const survivingAgent = await openAgent(secondRegion, deadline);
      assert.equal(survivingAgent.cursor, changed.cursor);
      assert.deepEqual(await survivingAgent.replay(original.cursor), [changed]);
      mcp.recoveryMs = Math.round(performance.now() - lost);
      assert.ok(mcp.recoveryMs <= maxRecoveryMs, "MCP change replay exceeded the configured limit");
      mcp.replayedReceipts = 1;
      await survivingAgent.close();
    }
    const resumedNote = await connect(edge, notePath, {region: secondRegion});
    const snapshot = await resumedNote.frame("snapshot");
    assert.deepEqual(snapshot, {type: "snapshot", ...beforeOutage.snapshot});
    const recovered = newDocument(snapshot.snapshot);
    assert.equal(recovered.getText("body").toString(), body.toString());
    async function uploadNote(update) {
      const result = await request(edge, notePath, {method: "PUT", body: {update}});
      assert.equal(result.status, 200);
      assert.equal(result.headers.get(regionHeader), secondRegion);
      return (await result.json()).revision;
    }
    assert.equal(await uploadNote(beforeOutage.snapshot.snapshot), baselineRevision);
    body.insert(body.length, " and continued in the surviving region");
    assert.equal(await uploadNote(noteUpdate()), baselineRevision + 1);
    const updatedNote = await resumedNote.frame("snapshot");
    assert.equal(updatedNote.revision, baselineRevision + 1);
    const recoveredNote = await eventually("replaying the interrupted HTTP note wait", deadline, async () => {
      if (readFailure) throw readFailure;
      const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
      const page = await httpPage(edge, secondRegion, baselineNotePath, signal, "HTTP note wait");
      return page.body ? page : null;
    });
    verifyNoteDelta(recoveredNote.body, beforeOutage.snapshot, updatedNote.revision, body.toString());
    httpNotes.replayedRevision = recoveredNote.body.revision;
    httpNotes.recoveryMs = Math.round(recoveredNote.completedAt - lost);
    assert.ok(httpNotes.recoveryMs <= maxRecoveryMs, "HTTP note replay exceeded the configured limit");

    assert.deepEqual(await readWriteReceipt(edge, secondRegion, write.key), original);
    assert.deepEqual(await (await request(edge, itemPath, write)).json(), original);
    assert.deepEqual(await (await request(edge, itemPath, edit)).json(), changed);
    await checkAttachment(edge, file, blobPath, fileDigest, secondRegion);
    const resumed = await connect(edge, "/events", {region: secondRegion, after: original.cursor});
    assert.equal((await resumed.frame("ready")).cursor, original.cursor);
    const changes = await resumed.frame("changes");
    assert.equal(changes.cursor, changed.cursor);
    assert.deepEqual(changes.changes, [changed]);
    if (dependencies) {
      await eventually("verifying the failed region's dependencies and survivor quorums", deadline, () => {
        if (readFailure) throw readFailure;
        return dependencies.outage();
      });
      dependencies.evidence.recoveryMs = Math.round(performance.now() - lost);
      assert.ok(dependencies.evidence.recoveryMs <= maxRecoveryMs, "Dependency recovery exceeded the configured limit");
    }
    assert.deepEqual(await (await request(secondary, notePath)).json(), {
      revision: updatedNote.revision, snapshot: updatedNote.snapshot
    });
    const stored = await request(edge, nextPath, {method: "PUT", body: next});
    assert.equal(stored.status, 200);
    assert.equal(stored.headers.get(regionHeader), secondRegion);
    await stored.body?.cancel();
    await checkAttachment(secondary, next, nextPath, nextDigest, secondRegion);
    await verifyCopies("outage", [outageFile], firstRegion, performance.now() + maxRecoveryMs,
      "verifying the outage attachment on a write quorum");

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
    const collaboration = await activeCollaboration({gateways: [{origin: edge, region: secondRegion}],
      checkGateways: [{origin: secondary, region: secondRegion}], itemRevision: changed.revision,
      noteRevision: updatedNote.revision, originalText: body.toString(), offline, phase: "after recovery"});
    let resumeCursor = changed.cursor;
    if (transferProbe) {
      const imported = await transferProbe.import(edge, secondRegion);
      assert.equal(BigInt(imported), BigInt(changed.cursor) + 1n);
      referenceTransfer.importedDuringOutage = true;
      referenceTransfer.attachment = transferProbe.attachment;
      resumeCursor = await eventually("waiting for the transferred PDF to be indexed", performance.now() + maxRecoveryMs, () => {
        if (readFailure) throw readFailure;
        return transferProbe.indexedCursor(secondary, secondRegion);
      });
      referenceTransfer.indexedDuringOutage = true;
      await transferProbe.verify(secondary, secondRegion);
      resumeCursor = await transferProbe.recapture(edge, secondRegion, resumeCursor);
      referenceTransfer.recapturedDuringOutage = true;
      await verifyCopies("outage", [outageFile, transferProbe.attachment], firstRegion, performance.now() + maxRecoveryMs,
        "verifying the transferred PDF and outage attachment on a write quorum");
      referenceTransfer.verifiedOnSurvivor = true;
    }
    await checkReuse("outage", edge, secondRegion, transferProbe ? [baselineFile, outageFile, transferProbe.attachment] : [baselineFile, outageFile]);
    if (researchProbe) {
      const {cursor, details} = await researchProbe.run(edge, secondRegion);
      research.outage = details;
      resumeCursor = cursor;
      await researchProbe.verify(secondary, secondRegion);
      research.verifiedOnSurvivor = true;
    }
    if (browserRecovery) Object.assign(browserReader, await browserRecovery);
    assert.equal(await ready(primary), null, "Primary gateway returned before the probe ended");
    if (dependencies) assert.ok(await dependencies.outage(), "Regional dependencies changed before restoration");
    await checkCanaryReads(secondRegion, phase.writeAcknowledged, "after recovery");
    const failback = restorePrimary && await verifyFailback({firstRegion, secondRegion, expectedRecord: updatedRecord,
      expectedNote: collaboration.snapshot, receipts: [[write, original], [edit, changed]], resumeCursor,
      duringFile: {bytes: next, path: nextPath, hash: nextDigest}});
    const readContinuity = await finishReadProbes();
    if (readFailure) throw readFailure;
    return {primaryRegion: firstRegion, survivingRegion: secondRegion, recoveryMs, receiptRecoveryMs, readContinuity, httpChanges, httpNotes,
      ...(expectedBuildRevision && {buildRevision: expectedBuildRevision}),
      readP95Ms: p95(samples), readSamples: samples.length, ...collaboration.measurements,
      preOutageCollaboration: {...preOutageCollaboration, preservedRevision: baselineRevision},
      acknowledgedReceiptsPreserved: 2, liveNoteRevisionsPreserved: 2, attachmentsVerified: transferProbe ? 3 : 2,
      ...(failback && {failback}), ...(mcp && {mcp}), ...(referenceTransfer && {referenceTransfer}),
      ...(attachmentReuse && {attachmentReuse}), ...(research && {research}),
      ...(browserReader && {browserReader}),
      ...(dependencies && {dependencies: dependencies.evidence}),
      ...(attachmentReplicas && {attachmentReplicas: attachmentReplicas.evidence})};
  } catch (error) {
    const readContinuity = await finishReadProbes();
    if (error instanceof Error) {
      if (readContinuity) error.readContinuity = readContinuity;
      if (preOutageCollaboration) error.preOutageCollaboration = preOutageCollaboration;
      if (Object.keys(httpChanges).length) error.httpChanges = httpChanges;
      if (Object.keys(httpNotes).length) error.httpNotes = httpNotes;
      if (mcp) error.mcp = mcp;
      if (referenceTransfer) error.referenceTransfer = referenceTransfer;
      if (attachmentReuse) error.attachmentReuse = attachmentReuse;
      if (research) error.research = research;
      if (browserReader) error.browserReader = browserReader;
      if (dependencies) error.dependencies = dependencies.evidence;
      if (attachmentReplicas) error.attachmentReplicas = attachmentReplicas.evidence;
    }
    throw error;
  } finally {
    for (const wait of httpWaits) wait.abort();
    for (const socket of sockets) socket.terminate();
    for (const document of documents) document.destroy();
    await Promise.allSettled([...agents.map(agent => agent.close()), reader?.close()]);
    await Promise.allSettled([...members, ...probeMembers].map(async ({id}) => {
      const response = await request(edge, "/members/" + id, {method: "DELETE"});
      await response.body?.cancel();
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  let attachmentReplicas;
  try {
    const {values: {release}} = parseArgs({options: {release: {type: "boolean", default: false}}});
    const expectedBuildRevision = env.METIS_REGION_EXPECT_REVISION;
    const inventoryFile = env.METIS_REGION_DEPENDENCIES_FILE;
    if (release && !isBuildRevision(expectedBuildRevision)) {
      throw new Error("Set METIS_REGION_EXPECT_REVISION to the full Git commit SHA of the server candidate");
    }
    if (release && !inventoryFile) {
      throw new Error("Set METIS_REGION_DEPENDENCIES_FILE to the regional dependency inventory");
    }
    let dependencies;
    if (inventoryFile) {
      const inventory = JSON.parse(await readFile(inventoryFile, "utf8"));
      dependencies = regionalDependencyProbe(inventory);
      attachmentReplicas = regionalAttachmentProbe(inventory, env);
      if (release && !attachmentReplicas) throw new Error("Configure direct storage access for every object store in the inventory");
    }
    const verify = setting => release || env[setting] === "1";
    const result = await regionalDrill({edge: env.METIS_REGION_EDGE_URL, primary: env.METIS_REGION_PRIMARY_URL,
      secondary: env.METIS_REGION_SECONDARY_URL, library: env.METIS_REGION_LIBRARY_ID, token: env.METIS_REGION_TOKEN,
      maxRecoveryMs: Number(env.METIS_REGION_MAX_RECOVERY_MS ?? 45000), outageWaitMs: Number(env.METIS_REGION_OUTAGE_WAIT_MS ?? 120000),
      restoreWaitMs: Number(env.METIS_REGION_RESTORE_WAIT_MS ?? 180000), collaborators: Number(env.METIS_REGION_COLLABORATORS ?? 4),
      verifyMcp: verify("METIS_REGION_VERIFY_MCP"),
      verifyTransfers: verify("METIS_REGION_VERIFY_TRANSFERS"),
      verifyAttachmentReuse: verify("METIS_REGION_VERIFY_ATTACHMENT_REUSE"),
      verifyResearch: verify("METIS_REGION_VERIFY_RESEARCH"), researchWaitMs: Number(env.METIS_REGION_RESEARCH_WAIT_MS ?? 120000),
      verifyBrowser: verify("METIS_REGION_VERIFY_BROWSER"),
      expectedBuildRevision,
      dependencies, attachmentReplicas,
      ...(verify("METIS_REGION_VERIFY_FAILBACK") && {
        restorePrimary: () => console.log("Restore the former primary region now. Keep the edge on the surviving region."),
        routePrimary: () => console.log("The returning gateway verified the outage data. Route the test edge back to it now.")
      })});
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error("Regional drill failed", error.message);
    if (error.readContinuity || error.preOutageCollaboration || error.httpChanges || error.httpNotes || error.mcp ||
        error.referenceTransfer || error.dependencies || error.attachmentReplicas || error.attachmentReuse || error.research || error.browserReader) {
      console.error(JSON.stringify({readContinuity: error.readContinuity, preOutageCollaboration: error.preOutageCollaboration,
        httpChanges: error.httpChanges, httpNotes: error.httpNotes, mcp: error.mcp, referenceTransfer: error.referenceTransfer,
        dependencies: error.dependencies,
        attachmentReplicas: error.attachmentReplicas, attachmentReuse: error.attachmentReuse, research: error.research,
        browserReader: error.browserReader}));
    }
    process.exitCode = 1;
  } finally {
    attachmentReplicas?.close();
  }
}
