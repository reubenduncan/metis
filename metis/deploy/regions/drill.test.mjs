import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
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
import {regionalDrill} from "./drill.mjs";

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
  async function start(store, region) {
    const context = libraryContext(store, library, tokenDigest(token), root);
    const worker = region === "east" ? startWorker(store.jobs, context.blobs, null, undefined, null) : null;
    const server = apiServer(scope => scope === library ? context : null, {
      ready: async () => true, region, agentOrigin, provider: null, discover: null, worker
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
    library, token, collaborators: 3, maxRecoveryMs: 12000, restoreWaitMs: 12000, verifyMcp: true, verifyTransfers: true};
  await assert.rejects(regionalDrill({...options, failPrimary() { throw new Error("Outage aborted"); }}), error => {
    assert.equal(error.message, "Outage aborted");
    assert.equal(error.preOutageCollaboration.collaborativeEdits, 18);
    assert.equal(error.preOutageCollaboration.preservedRevision, undefined);
    assert.ok(error.readContinuity.reference.attempts > 0);
    assert.ok(error.mcp.primaryNotificationMs >= 0);
    assert.deepEqual(error.referenceTransfer, {capturedBeforeOutage: true});
    return true;
  });
  const result = await regionalDrill({...options,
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
    routePrimary: () => route(returning.origin)});
  const baseline = result.preOutageCollaboration;
  assert.deepEqual(baseline.regions.map(({readP95Ms, ...traffic}) => traffic), [
    {region: "west", editors: 2, readSamples: 12, httpEdits: 6, websocketEdits: 6},
    {region: "east", editors: 1, readSamples: 6, httpEdits: 3, websocketEdits: 3}]);
  assert.deepEqual([baseline.collaborativeEdits, baseline.httpEdits, baseline.websocketEdits, baseline.preservedRevision], [18, 9, 9, 19]);
  assert.equal(result.offlineEditsReplayed, 3);
  assert.equal(result.failback.noteRevision, 39);
  assert.equal(result.failback.crossGatewayUpdatesVerified, true);
  assert.equal(result.mcp.replayedReceipts, 1);
  assert.ok(result.mcp.recoveryMs >= result.recoveryMs);
  assert.ok(result.mcp.primaryNotificationMs >= 0);
  assert.ok(result.mcp.failbackNotificationMs >= 0);
  assert.deepEqual(result.referenceTransfer, {capturedBeforeOutage: true, importedDuringOutage: true, indexedDuringOutage: true,
    verifiedOnSurvivor: true, verifiedOnReturningGateway: true, verifiedAfterFailback: true});
  const members = await west.members.list();
  for (const [name, expectedRole] of [["Regional MCP drill reader", "reader"], ["Regional drill browser capture", "capture"]]) {
    const probeMembers = members.filter(member => member.name === name);
    assert.equal(probeMembers.length, 2);
    assert.ok(probeMembers.every(({role, revokedAt}) => role === expectedRole && Number.isFinite(revokedAt)));
  }
});
