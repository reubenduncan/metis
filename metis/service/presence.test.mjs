import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";
import {WebSocket} from "ws";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import {api} from "./server.mjs";

test("presence stays scoped to an active reference across gateways and expires without a durable edit", {timeout: 20000}, async t => {
  const connection = process.env.DATABASE_URL;
  const [scope, another, token, otherToken, item, second] = Array.from({length: 6}, randomUUID);
  const left = await openLibrary(connection, scope);
  const right = await openLibrary(connection, scope);
  const separate = await openLibrary(connection, another);
  const sql = database(connection);
  const servers = [], sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await Promise.all(servers.map(server => server.shutdown()));
    await Promise.all([left.close(), right.close(), separate.close(), sql.destroy()]);
  });
  async function gateway(library, libraryId, credential) {
    const server = api(library, libraryId, credential, undefined, null, null);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    return "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + libraryId + "/events";
  }
  const primary = await gateway(left, scope, token), replica = await gateway(right, scope, token);
  const isolated = await gateway(separate, another, otherToken);
  const reader = await left.members.issue({name: "Field reader", role: "reader"});
  const editor = await right.members.issue({name: "Coauthor", role: "editor"});
  const abandoned = await right.members.issue({name: "Disconnected reader", role: "reader"});
  await left.put(item, randomUUID(), 0, {title: "First reference", type: "book"});
  await left.put(second, randomUUID(), 0, {title: "Second reference", type: "book"});
  await separate.put(item, randomUUID(), 0, {title: "Other library with the same ID", type: "book"});
  const cursor = await left.changeCursor();

  async function connect(url, credential) {
    const socket = new WebSocket(url);
    sockets.push(socket);
    const status = new Map();
    await once(socket, "open");
    const ready = once(socket, "message");
    const closed = once(socket, "close");
    socket.on("message", raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "presence") status.set(frame.item, frame);
    });
    socket.send(JSON.stringify({type: "auth", token: credential, presence: true}));
    const [frame] = await ready;
    assert.equal(JSON.parse(frame.toString()).presence, true);
    return {socket, status, closed, focus(viewed) { socket.send(JSON.stringify({type: "focus", item: viewed})); }};
  }
  async function viewers(session, id, names) {
    const deadline = Date.now() + 4500;
    do {
      const frame = session.status.get(id);
      if (frame && JSON.stringify(frame.viewers.map(viewer => viewer.name).sort()) === JSON.stringify(names)) return frame;
      await sleep(40);
    } while (Date.now() < deadline);
    assert.deepEqual(session.status.get(id)?.viewers.map(viewer => viewer.name).sort(), names);
  }

  const root = await connect(primary, token);
  const observer = await connect(replica, reader.token), secondTab = await connect(primary, reader.token);
  const coauthor = await connect(replica, editor.token), otherLibrary = await connect(isolated, otherToken);
  root.focus(item);
  observer.focus(item);
  secondTab.focus(item);
  coauthor.focus(second);
  otherLibrary.focus(item);
  await viewers(root, item, ["Field reader"]);
  await viewers(coauthor, second, []);
  await viewers(otherLibrary, item, []);
  await viewers(secondTab, item, ["Installation owner"]);
  coauthor.focus(item);
  const shared = await viewers(root, item, ["Coauthor", "Field reader"]);
  assert.equal(shared.more, false);
  assert.deepEqual(shared.viewers.map(viewer => viewer.role).sort(), ["editor", "reader"]);
  secondTab.focus(null);
  observer.socket.terminate();
  await observer.closed;
  await viewers(root, item, ["Coauthor"]);
  await right.members.revoke(editor.id);
  assert.equal((await coauthor.closed)[0], 1008);
  await viewers(root, item, []);

  const crashedSocket = randomUUID();
  await right.presence.set(crashedSocket, item, abandoned);
  await viewers(root, item, ["Disconnected reader"]);
  await sql("metis_presence").where({library: scope, session: crashedSocket})
    .update({expires_at: new Date(Date.now() - 1000)});
  await viewers(root, item, []);
  assert.equal(await left.changeCursor(), cursor);
  assert.equal(otherLibrary.status.get(item).viewers.length, 0);
});
