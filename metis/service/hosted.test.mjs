import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {database} from "./database.mjs";
import {openHosted} from "./hosted.mjs";
import {apiServer} from "./server.mjs";
import {tokenDigest} from "./members.mjs";

test("one gateway routes isolated tenants to independent SQL and blob shards", {
  skip: !process.env.RESTORE_DATABASE_URL && "Requires two test databases",
  timeout: 30000
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "metis-hosted-"));
  const leftUrl = process.env.DATABASE_URL, rightUrl = process.env.RESTORE_DATABASE_URL;
  const env = {DIRECTORY_URL: leftUrl, WEST_URL: leftUrl, EAST_URL: rightUrl};
  assert.notEqual(leftUrl, rightUrl);
  const file = join(dir, "topology.json");
  const westFiles = join(dir, "west"), eastFiles = join(dir, "east");
  await writeFile(file, JSON.stringify({directoryEnv: "DIRECTORY_URL", shards: [
    {id: "west", region: "europe", databaseEnv: "WEST_URL", blobRoot: westFiles, maxConnections: 3},
    {id: "east", region: "asia", databaseEnv: "EAST_URL", blobRoot: eastFiles, maxConnections: 3}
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

  // Simulate a process dying after reserving an ID and before creating the row
  // on its shard. A gateway cannot open it until provisioning is completed.
  const directory = database(leftUrl);
  try {
    await directory("metis_library_placements").insert({id: pending, shard: "east",
      owner_digest: tokenDigest(owner(pending)), state: "provisioning"});
  } finally { await directory.destroy(); }
  assert.equal(await hosted.resolveLibrary(pending), null);

  async function gateway() {
    const frontend = await openHosted(file, env);
    const server = apiServer(frontend.resolveLibrary, {ready: frontend.ready, provider: null, discover: null});
    runners.push({hosted: frontend, server});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  const primary = await gateway(), replica = await gateway();
  async function request(origin, library, endpoint, {method = "GET", body, key = randomUUID(), token = owner(library)} = {}) {
    return fetch(origin + "/v1/libraries/" + library + endpoint, {
      method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": key}
    });
  }
  assert.equal((await fetch(primary + "/ready")).status, 200);
  assert.equal((await request(primary, pending, "/items")).status, 401);
  assert.deepEqual(await hosted.provision(pending, "east", owner(pending)), {id: pending, shard: "east", region: "asia"});
  assert.equal((await request(primary, pending, "/items")).status, 200);
  assert.equal((await request(primary, east, "/items", {token: owner(west)})).status, 401);
  assert.equal((await request(primary, randomUUID(), "/items", {token: owner(west)})).status, 401);

  const key = randomUUID();
  for (const [library, title] of [[west, "Western catalogue"], [east, "Eastern catalogue"]]) {
    assert.equal((await request(primary, library, "/items/" + item, {method: "PUT", key,
      body: {baseRevision: 0, data: {type: "book", title}}})).status, 200);
    assert.equal((await (await request(replica, library, "/items/" + item)).json()).data.title, title);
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
  assert.equal((await request(primary, west, "/blobs/" + hash, {method: "PUT", body: content})).status, 200);
  assert.equal((await request(primary, east, "/blobs/" + hash)).status, 404);
  assert.deepEqual(await readFile(join(westFiles, west, hash)), content);
  assert.equal(await (await request(replica, west, "/blobs/" + hash)).text(), content.toString());

  const {token: editor} = await (await request(primary, west, "/members", {method: "POST",
    body: {name: "Western editor", role: "editor"}})).json();
  assert.equal((await request(replica, east, "/items", {token: editor})).status, 401);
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
