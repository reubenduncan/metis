import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer as createHttpServer} from "node:http";
import {createConnection, createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {libraryContext} from "../../service/context.mjs";
import {openLibrary} from "../../service/library.mjs";
import {tokenDigest} from "../../service/members.mjs";
import {apiServer} from "../../service/server.mjs";
import {startWorker} from "../../service/worker.mjs";
import {buildRevisionHeader} from "../../service/build-revision.mjs";
import {regionalDrill} from "./drill.mjs";

const candidateRevision = "a".repeat(40);
const previousRevision = "b".repeat(40);

test("a release drill rejects a stale readiness response and a stale successful library response", async t => {
  let mutations = 0;
  async function gateway(region, readyRevision, requestRevision = readyRevision) {
    const server = createHttpServer((request, response) => {
      const ready = request.url === "/ready";
      const revision = ready ? readyRevision : requestRevision;
      if (!ready) mutations++;
      if (revision) response.setHeader(buildRevisionHeader, revision);
      response.setHeader("x-metis-gateway-region", region);
      request.resume();
      response.end("{}");
    });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  const [primary, secondary, missingRevision, edge] = await Promise.all([
    gateway("west", candidateRevision), gateway("east", candidateRevision),
    gateway("east"), gateway("west", candidateRevision, previousRevision)
  ]);
  const options = {edge, primary, secondary, library: randomUUID(), token: randomBytes(32).toString("hex"),
    expectedBuildRevision: candidateRevision, failPrimary() { assert.fail("A mismatched build must never reach the outage"); }};
  await assert.rejects(regionalDrill({...options, secondary: missingRevision}), /reported no valid build revision/);
  assert.equal(mutations, 0);
  await assert.rejects(regionalDrill(options), new RegExp("reported " + previousRevision + " while testing " + candidateRevision));
  assert.equal(mutations, 1);
});

test("the regional drill preserves shared notes, reference transfers and MCP subscriptions through failover and failback", {
  skip: !process.env.DATABASE_URL && "Requires a test database", timeout: 40000
}, async t => {
  const library = randomUUID();
  const token = randomBytes(32).toString("hex");
  const root = await mkdtemp(join(tmpdir(), "metis-regions-test-"));
  const gateways = new Set();
  const clients = new Set();
  let west, east, edge, target;
  t.after(async () => {
    for (const client of clients) client.destroy();
    if (edge?.listening) await new Promise(resolve => edge.close(resolve));
    await Promise.all([...gateways].map(gateway => gateway.shutdown()));
    await Promise.all([west?.close(), east?.close()]);
    await rm(root, {recursive: true, force: true});
  });
  west = await openLibrary(process.env.DATABASE_URL, library);
  east = await openLibrary(process.env.DATABASE_URL, library);

  edge = createServer(client => {
    clients.add(client);
    const upstream = createConnection({host: target.hostname, port: Number(target.port)});
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close).once("close", () => { clients.delete(client); close(); });
    upstream.on("error", close).once("close", close);
    client.pipe(upstream).pipe(client);
  });
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  const agentOrigin = new URL("http://127.0.0.1:" + edge.address().port);
  async function start(store, region, buildRevision = candidateRevision) {
    const context = libraryContext(store, library, tokenDigest(token), root);
    const worker = region === "east" ? startWorker(store.jobs, context.blobs, null, undefined, null) : null;
    const server = apiServer(scope => scope === library ? context : null, {
      ready: async () => true, region, agentOrigin, provider: null, discover: null, worker, buildRevision
    });
    gateways.add(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {server, origin: "http://127.0.0.1:" + server.address().port};
  }
  function route(origin) {
    target = new URL(origin);
    for (const client of clients) client.destroy();
  }
  const primary = await start(west, "west"), secondary = await start(east, "east");
  let returning;
  route(primary.origin);
  const options = {edge: agentOrigin.origin, primary: primary.origin, secondary: secondary.origin,
    library, token, collaborators: 3, maxRecoveryMs: 12000, restoreWaitMs: 12000, verifyMcp: true, verifyTransfers: true,
    verifyAttachmentReuse: true, expectedBuildRevision: candidateRevision};
  await assert.rejects(regionalDrill({...options, failPrimary() { throw new Error("Outage aborted"); }}), error => {
    assert.equal(error.message, "Outage aborted");
    assert.equal(error.preOutageCollaboration.collaborativeEdits, 18);
    assert.equal(error.preOutageCollaboration.preservedRevision, undefined);
    assert.ok(error.readContinuity.reference.attempts > 0);
    assert.ok(error.mcp.primaryNotificationMs >= 0);
    assert.deepEqual(error.referenceTransfer, {capturedBeforeOutage: true});
    assert.equal(error.attachmentReuse?.baseline.length, 2);
    return true;
  });
  const replicaChecks = [];
  let restoreChecks = 0;
  const attachmentReplicas = {evidence: replicaChecks, verify(stage, scope, files, primaryRegion) {
    assert.equal(scope, library);
    assert.equal(primaryRegion, "west");
    replicaChecks.push({stage, files});
    return stage !== "restored" || ++restoreChecks === 2;
  }};
  const result = await regionalDrill({...options, attachmentReplicas,
    async failPrimary() {
      await primary.server.shutdown();
      gateways.delete(primary.server);
      await delay(300);
      route(secondary.origin);
    },
    async restorePrimary() {
      returning = await start(west, "west");
      return returning.origin;
    },
    routePrimary() {
      assert.equal(restoreChecks, 2, "The edge must wait for the restored attachment replicas");
      route(returning.origin);
    }});
  assert.deepEqual(result.attachmentReplicas, replicaChecks);
  assert.deepEqual(replicaChecks.map(({stage}) => stage), ["baseline", "outage", "outage", "restored", "restored"]);
  const {attachment: transferredPdf, ...transferStages} = result.referenceTransfer;
  assert.match(transferredPdf.digest, /^[a-f0-9]{64}$/);
  assert.ok(transferredPdf.size > 0);
  assert.deepEqual(replicaChecks[2].files, [...replicaChecks[1].files, transferredPdf]);
  assert.deepEqual(replicaChecks.at(-1).files, [...replicaChecks[0].files, ...replicaChecks[2].files]);
  const [baselinePdf] = replicaChecks[0].files;
  const [outagePdf] = replicaChecks[1].files;
  const reused = (region, files) => files.map(file => ({region, ...file, reused: true}));
  assert.deepEqual(result.attachmentReuse, {
    baseline: [...reused("west", [baselinePdf]), {region: "west", ...outagePdf, reused: false}],
    outage: reused("east", [baselinePdf, outagePdf, transferredPdf]),
    returning: reused("west", [baselinePdf, outagePdf, transferredPdf]),
    failback: reused("west", [baselinePdf, outagePdf, transferredPdf])
  });
  assert.equal(result.attachmentsVerified, 3);
  assert.equal(result.failback.attachmentsVerified, 3);
  assert.ok(result.receiptRecoveryMs >= result.recoveryMs && result.receiptRecoveryMs <= options.maxRecoveryMs);
  assert.equal(result.failback.receiptLookupsVerified, 4);
  const baseline = result.preOutageCollaboration;
  assert.equal(result.buildRevision, candidateRevision);
  assert.deepEqual(baseline.regions.map(({readP95Ms, ...traffic}) => traffic), [
    {region: "west", editors: 2, readSamples: 12, httpEdits: 6, websocketEdits: 6},
    {region: "east", editors: 1, readSamples: 6, httpEdits: 3, websocketEdits: 3}]);
  assert.deepEqual([baseline.collaborativeEdits, baseline.httpEdits, baseline.websocketEdits, baseline.preservedRevision], [18, 9, 9, 19]);
  assert.equal(result.offlineEditsReplayed, 3);
  assert.equal(result.failback.noteRevision, 39);
  assert.equal(result.failback.crossGatewayUpdatesVerified, true);
  for (const {failback} of Object.values(result.readContinuity)) {
    assert.ok(failback.returnedGatewayReads > 0);
    assert.ok(failback.firstReturnedReadMs >= 0);
  }
  assert.equal(result.mcp.replayedReceipts, 1);
  assert.ok(result.mcp.recoveryMs >= result.recoveryMs);
  assert.ok(result.mcp.primaryNotificationMs >= 0);
  assert.ok(result.mcp.failbackNotificationMs >= 0);
  assert.deepEqual(transferStages, {capturedBeforeOutage: true, importedDuringOutage: true, indexedDuringOutage: true,
    recapturedDuringOutage: true, verifiedOnSurvivor: true, verifiedOnReturningGateway: true, verifiedAfterFailback: true});
  const members = await west.members.list();
  for (const [name, expectedRole] of [["Regional MCP drill reader", "reader"], ["Regional drill browser capture", "capture"]]) {
    const probeMembers = members.filter(member => member.name === name);
    assert.equal(probeMembers.length, 2);
    assert.ok(probeMembers.every(({role, revokedAt}) => role === expectedRole && Number.isFinite(revokedAt)));
  }

  // Keep ordinary edge requests on the candidate, then simulate a separate route for each live protocol.
  const staleGateway = await start(west, "west", previousRevision);
  const noOutage = {...options, primary: returning.origin, verifyTransfers: false,
    failPrimary() { assert.fail("The drill must reject the misrouted request before starting the outage"); }};
  const requestListener = returning.server.listeners("request")[0];
  const secondaryListener = secondary.server.listeners("request")[0];
  let splitRange = true;
  function splitAttachment(request, response) {
    if (request.method === "GET" && request.url.includes("/blobs/") && Boolean(request.headers.range) === splitRange) {
      requestListener(request, response);
    } else secondaryListener(request, response);
  }
  secondary.server.off("request", secondaryListener).on("request", splitAttachment);
  await assert.rejects(regionalDrill({...noOutage, verifyMcp: false}), /Attachment range did not reach the expected region east/);
  splitRange = false;
  await assert.rejects(regionalDrill({...noOutage, verifyMcp: false}), /Attachment download did not reach the expected region east/);
  secondary.server.off("request", splitAttachment).on("request", secondaryListener);

  function splitReceipt(request, response) {
    if (request.method === "GET" && request.url.includes("/receipts/")) requestListener(request, response);
    else secondaryListener(request, response);
  }
  secondary.server.off("request", secondaryListener).on("request", splitReceipt);
  await assert.rejects(regionalDrill({...noOutage, verifyMcp: false}), /Write receipt did not reach the expected region east/);
  secondary.server.off("request", splitReceipt).on("request", secondaryListener);

  function splitRequest(request, response) {
    if (request.url.endsWith("/mcp")) staleGateway.server.emit("request", request, response);
    else requestListener(request, response);
  }
  returning.server.off("request", requestListener).on("request", splitRequest);
  await assert.rejects(regionalDrill(noOutage), new RegExp("MCP .*reported " + previousRevision));
  returning.server.off("request", splitRequest).on("request", requestListener);

  const upgradeListeners = returning.server.listeners("upgrade");
  returning.server.removeAllListeners("upgrade");
  let splitNotes = false;
  function splitUpgrade(request, stream, head) {
    if (!splitNotes && request.url.endsWith("/events")) staleGateway.server.emit("upgrade", request, stream, head);
    else if (splitNotes && request.url.includes("/notes/")) secondary.server.emit("upgrade", request, stream, head);
    else for (const listener of upgradeListeners) listener(request, stream, head);
  }
  returning.server.on("upgrade", splitUpgrade);
  await assert.rejects(regionalDrill({...noOutage, verifyMcp: false}), new RegExp("WebSocket .*reported " + previousRevision));
  splitNotes = true;
  await assert.rejects(regionalDrill({...noOutage, verifyMcp: false}), /WebSocket did not reach the expected region west/);
  returning.server.off("upgrade", splitUpgrade);
  for (const listener of upgradeListeners) returning.server.on("upgrade", listener);

  await assert.rejects(regionalDrill({...options, primary: returning.origin,
    async failPrimary() {
      await returning.server.shutdown();
      gateways.delete(returning.server);
      route(secondary.origin);
    },
    restorePrimary: async () => (await start(west, "west", previousRevision)).origin,
    routePrimary() { assert.fail("The edge must stay on the verified survivor"); }
  }), error => {
    assert.match(error.message, new RegExp("reported " + previousRevision));
    assert.equal(error.referenceTransfer.verifiedOnSurvivor, true);
    assert.equal(error.referenceTransfer.verifiedOnReturningGateway, undefined);
    return true;
  });
});
