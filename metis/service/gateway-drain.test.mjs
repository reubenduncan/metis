import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once, on} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {request as httpRequest} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {mcpOrigin} from "../agents/http.mjs";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("a draining gateway withdraws readiness and preserves admitted HTTP, MCP and note edits", {
  skip: !process.env.DATABASE_URL && "Requires a test database", timeout: 20000
}, async t => {
  const scope = randomUUID(), noteId = randomUUID(), reference = randomUUID(), agentReference = randomUUID();
  const token = randomBytes(32).toString("hex"), publicOrigin = mcpOrigin("http://127.0.0.1");
  const root = await mkdtemp(join(tmpdir(), "metis-gateway-drain-"));
  const pendingReady = Promise.withResolvers(), pendingWrite = Promise.withResolvers();
  const pendingAgent = Promise.withResolvers(), pendingNote = Promise.withResolvers();
  const enteredReady = Promise.withResolvers(), enteredWrite = Promise.withResolvers();
  const enteredAgent = Promise.withResolvers(), enteredNote = Promise.withResolvers();
  let blockAgent = false, socket, gateway, survivor, library;
  const agent = new Client({name: "rolling-gateway-check", version: "1.0.0"}, {versionNegotiation: {mode: "modern"}});
  const document = new Y.Doc();
  t.after(async () => {
    for (const gate of [pendingReady, pendingWrite, pendingAgent, pendingNote]) gate.resolve(true);
    socket?.terminate();
    document.destroy();
    await agent.close();
    for (const server of [gateway, survivor]) if (server?.listening) await server.shutdown();
    await library?.close();
    await rm(root, {recursive: true, force: true});
  });
  library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), root);
  const west = {...context, async authenticate(credential) {
    if (blockAgent) {
      blockAgent = false;
      enteredAgent.resolve();
      await pendingAgent.promise;
    }
    return context.authenticate(credential);
  }, library: {...library, async put(...input) {
    if (input[0] === reference) {
      enteredWrite.resolve();
      await pendingWrite.promise;
    }
    return library.put(...input);
  }, async mergeNoteBatch(...input) {
    enteredNote.resolve();
    await pendingNote.promise;
    return library.mergeNoteBatch(...input);
  }}};
  gateway = apiServer(id => id === scope ? west : null, {ready: async () => true, async readyShard() {
    enteredReady.resolve();
    return pendingReady.promise;
  }, agentOrigin: publicOrigin, region: "west", provider: null, discover: null});
  survivor = apiServer(id => id === scope ? context : null, {
    ready: async () => true, region: "east", agentOrigin: null, provider: null, discover: null
  });
  const [primary, secondary] = await Promise.all([gateway, survivor].map(async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }));
  publicOrigin.port = String(gateway.address().port);

  const endpoint = "/v1/libraries/" + scope;
  const notePath = endpoint + "/notes/" + noteId;
  const source = new URL(endpoint + "/mcp", primary);
  await agent.connect(new StreamableHTTPClientTransport(source, {
    requestInit: {headers: {authorization: "Bearer " + token}}
  }));
  const resource = `metis://libraries/${scope}/changes`;
  const subscription = await agent.listen({resourceSubscriptions: [resource]});
  assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, [resource]);
  socket = new WebSocket(primary.replace("http:", "ws:") + notePath);
  const messages = on(socket, "message", {close: ["close"]}), closed = once(socket, "close");
  await once(socket, "open");
  socket.send(JSON.stringify({type: "auth", token}));
  assert.equal(JSON.parse((await messages.next()).value[0]).type, "snapshot");
  document.getText("body").insert(0, "A note acknowledged before shutdown");
  socket.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64")}));
  await enteredNote.promise;

  const writeKey = randomUUID();
  const write = {method: "PUT", headers: {authorization: "Bearer " + token, "idempotency-key": writeKey, "content-type": "application/json"},
    body: JSON.stringify({baseRevision: 0, data: {type: "book", title: "Saved during the restart"}})};
  const writePath = endpoint + "/items/" + reference;
  const writing = fetch(primary + writePath, write);
  await enteredWrite.promise;
  const earlierReady = fetch(primary + "/ready/shards/west");
  await enteredReady.promise;
  blockAgent = true;
  const agentWrite = {id: agentReference, idempotencyKey: randomUUID(), data: {type: "report", title: "Agent write during restart"}};
  const calling = agent.callTool({name: "create_reference", arguments: agentWrite});
  await enteredAgent.promise;

  const shutdown = gateway.shutdown();
  const ready = await Promise.all(["/ready", "/ready/shards/west"].map(path => fetch(primary + path, {signal: AbortSignal.timeout(4000)})));
  assert.deepEqual(await Promise.all(ready.map(async response => [response.status, await response.json()])),
    [[503, {ready: false}], [503, {ready: false}]]);
  pendingReady.resolve(true);
  const stale = await earlierReady;
  assert.equal(stale.status, 503);
  await stale.body?.cancel();
  const lateAgent = await fetch(source, {signal: AbortSignal.timeout(4000)});
  assert.equal(lateAgent.status, 503);
  assert.equal(lateAgent.headers.get("retry-after"), "1");
  await lateAgent.body?.cancel();
  const upgrade = httpRequest(primary + notePath, {headers: {connection: "Upgrade", upgrade: "websocket"}});
  upgrade.end();
  const [refused] = await once(upgrade, "response");
  assert.equal(refused.statusCode, 503);
  refused.resume();
  assert.equal(await subscription.closed, "graceful");

  pendingWrite.resolve();
  pendingAgent.resolve();
  pendingNote.resolve();
  const [written, result] = await Promise.all([writing, calling]);
  assert.equal(written.status, 200);
  assert.ok(!result.isError, JSON.stringify(result.content));
  const receipt = await written.json();
  const agentReceipt = result.structuredContent;
  assert.equal(agentReceipt.id, agentReference);
  let ack;
  while (ack?.type !== "ack") {
    const next = await messages.next();
    assert.equal(next.done, false, "The note socket closed before acknowledging the edit");
    ack = JSON.parse(next.value[0]);
  }
  assert.equal(ack.revision, 1);
  assert.equal((await closed)[0], 1012);
  await shutdown;
  assert.deepEqual(await (await fetch(secondary + writePath, write)).json(), receipt);
  assert.equal((await library.get(agentReference)).revision, agentReceipt.revision);
  const recovered = new Y.Doc();
  try {
    const response = await fetch(secondary + notePath, {headers: {authorization: "Bearer " + token}});
    assert.equal(response.status, 200);
    const {revision, snapshot} = await response.json();
    assert.equal(revision, ack.revision);
    Y.applyUpdate(recovered, Buffer.from(snapshot, "base64"));
    assert.equal(recovered.getText("body").toString(), document.getText("body").toString());
  } finally { recovered.destroy(); }
});
