import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {api} from "./server.mjs";
import {openLibrary} from "./library.mjs";

test("team credentials have scoped roles and revocation gates replay across service instances", {timeout: 20000}, async t => {
  const scope = randomUUID(), otherScope = randomUUID(), owner = randomUUID(), item = randomUUID();
  const sockets = [];
  const instances = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const {server, library} of instances) {
      if (server.listening) await server.shutdown();
      await library.close();
    }
  });
  async function gateway(id) {
    const library = await openLibrary(process.env.DATABASE_URL, id);
    const server = api(library, id, owner);
    instances.push({server, library});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {library, origin: "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + id};
  }
  const primary = await gateway(scope), replica = await gateway(scope), isolated = await gateway(otherScope);
  const request = (instance, path, token = owner, method = "GET", body) => fetch(instance.origin + path, {
    method, body: JSON.stringify(body),
    headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": randomUUID()}
  });
  async function issue(role, options) {
    const response = await request(primary, "/members", owner, "POST", {name: role, role, ...options});
    assert.equal(response.status, 201);
    return response.json();
  }
  const reader = await issue("reader");
  const editor = await issue("editor");
  const listed = (await (await request(primary, "/members")).json()).members;
  assert.equal(listed.length, 2);
  assert.ok(listed.every(member => !("token" in member) && !("digest" in member)));
  assert.equal((await request(replica, "/items", reader.token)).status, 200);
  assert.equal((await request(isolated, "/items", editor.token)).status, 401);
  assert.equal((await request(replica, "/members", editor.token)).status, 403);
  const body = {baseRevision: 0, data: {title: "Team reference", type: "book"}};
  assert.equal((await request(replica, "/items/" + item, reader.token, "PUT", body)).status, 403);
  assert.equal((await request(replica, "/items/" + item, editor.token, "PUT", body)).status, 200);
  const evidence = (await (await request(primary, "/audit")).json()).changes;
  assert.equal(evidence[0].actor, editor.id);
  assert.equal((await request(primary, "/audit", editor.token)).status, 403);

  async function connect(token) {
    const socket = new WebSocket(replica.origin.replace("http:", "ws:") + "/notes/" + item);
    sockets.push(socket);
    const ready = once(socket, "open");
    await ready;
    const message = once(socket, "message").then(([bytes]) => JSON.parse(bytes.toString()));
    socket.send(JSON.stringify({type: "auth", token}));
    assert.equal((await message).type, "snapshot");
    return socket;
  }
  const viewer = await connect(reader.token);
  const collaborator = await connect(editor.token);
  const draft = new Y.Doc();
  draft.getText("body").insert(0, "Offline edit awaiting sync");
  const bytes = Buffer.from(Y.encodeStateAsUpdate(draft));
  const frame = JSON.stringify({type: "update", update: bytes.toString("base64")});
  const rejected = once(viewer, "message");
  viewer.send(frame);
  assert.equal(JSON.parse((await rejected)[0].toString()).type, "rejected");
  const disconnected = once(collaborator, "close");
  assert.equal((await request(primary, "/members/" + editor.id, owner, "DELETE")).status, 200);
  if (collaborator.readyState === WebSocket.OPEN) collaborator.send(frame);
  assert.equal((await disconnected)[0], 1008);
  assert.equal((await request(replica, "/items", editor.token)).status, 401);
  await assert.rejects(replica.library.mergeNote(item, bytes, editor), {status: 403});
  assert.equal((await replica.library.note(item)).revision, 0);
  assert.equal((await request(replica, "/items/" + item, editor.token, "PUT", body)).status, 401);

  const expiry = Date.now() + 500;
  const expiring = await issue("reader", {expiresAt: expiry});
  const expiringSocket = await connect(expiring.token);
  assert.equal((await once(expiringSocket, "close"))[0], 1008);
  assert.equal((await request(replica, "/items", expiring.token)).status, 401);
});
