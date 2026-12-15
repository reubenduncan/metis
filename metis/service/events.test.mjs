import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {WebSocket} from "ws";
import {api, apiServer} from "./server.mjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import {liveAdmission} from "./live-admission.mjs";

test("live library events resume from a cursor across replicas and disconnect revoked members", {timeout: 20000}, async t => {
  const scope = randomUUID(), token = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const writer = await openLibrary(process.env.DATABASE_URL, scope);
  const subscriber = await db.members.issue({name: "Observer", role: "reader"});
  const capture = await db.members.issue({name: "Browser", role: "capture"});
  const connections = [];
  const server = api(db, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of connections) socket.terminate();
    await server.shutdown();
    await db.close();
    await writer.close();
  });
  const origin = "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/events";
  async function connect(credential, after) {
    const socket = new WebSocket(origin);
    connections.push(socket);
    const frames = [];
    let pending;
    socket.on("message", raw => {
      frames.push(JSON.parse(raw.toString()));
      pending?.();
      pending = null;
    });
    await once(socket, "open");
    const close = once(socket, "close");
    socket.send(JSON.stringify({type: "auth", token: credential, after}));
    return {socket, close, async take() {
      if (!frames.length) await new Promise(resolve => { pending = resolve; });
      return frames.shift();
    }};
  }

  const item = randomUUID();
  const first = await writer.put(item, randomUUID(), 0, {type: "book", title: "Initial"});
  const second = await writer.patch(item, randomUUID(), 1, {title: "Second edit"});
  const old = await connect(subscriber.token, "0");
  assert.deepEqual(await old.take(), {type: "ready", cursor: "0"});
  assert.deepEqual(await old.take(), {type: "changes", cursor: "2", changes: [first, second]});
  old.socket.terminate();
  await old.close;
  const third = await writer.patch(item, randomUUID(), 2, {title: "Written while absent"});
  const resumed = await connect(subscriber.token, "2");
  assert.deepEqual(await resumed.take(), {type: "ready", cursor: "2"});
  assert.deepEqual(await resumed.take(), {type: "changes", cursor: "3", changes: [third]});
  const current = await connect(token);
  assert.deepEqual(await current.take(), {type: "ready", cursor: "3"});
  const collection = await writer.collections.put(randomUUID(), randomUUID(), {baseRevision: 0, name: "Library"});
  for (const stream of [current, resumed]) {
    assert.deepEqual(await stream.take(), {type: "changes", cursor: "4", changes: [collection]});
  }
  const invalid = await connect(token, "50");
  assert.equal((await invalid.close)[0], 1012);
  assert.equal((await (await connect(token, "invalid")).close)[0], 1008);
  const denied = await connect(capture.token, "0");
  assert.equal((await denied.close)[0], 1008);
  await writer.members.revoke(subscriber.id);
  assert.equal((await resumed.close)[0], 1008);
  const later = await writer.patch(item, randomUUID(), 3, {title: "Only active sessions"});
  assert.deepEqual(await current.take(), {type: "changes", cursor: "5", changes: [later]});
  current.socket.terminate();
  await current.close;

  const backlog = [];
  for (let i = 0; i < 103; i++) {
    backlog.push(await writer.patch(item, randomUUID(), 4 + i, {title: "Offline metadata " + i}));
  }
  const reconnect = await connect(token, "5");
  assert.deepEqual(await reconnect.take(), {type: "ready", cursor: "5"});
  assert.deepEqual(await reconnect.take(), {type: "changes", cursor: "105", changes: backlog.slice(0, 100)});
  assert.deepEqual(await reconnect.take(), {type: "changes", cursor: "108", changes: backlog.slice(100)});
  reconnect.socket.terminate();
  await reconnect.close;

  const endpoint = origin.replace(/^ws:/, "http:").replace(/\/events$/, "/changes");
  const get = (path, credential = token) => fetch(endpoint + path, {headers: {authorization: "Bearer " + credential}});
  const {cursor: through} = await (await get("/head")).json();
  const page = await get("?after=5&through=" + through);
  assert.equal(page.status, 200);
  const firstPage = await page.json();
  assert.deepEqual(firstPage, {through: "108", next: "105", changes: backlog.slice(0, 100)});
  const subsequent = await writer.patch(item, randomUUID(), 107, {title: "After the replay checkpoint"});
  const lastPage = await (await get(`?after=${firstPage.next}&through=${firstPage.through}`)).json();
  assert.deepEqual(lastPage, {through: "108", next: null, changes: backlog.slice(100)});
  assert.deepEqual(await (await get("?after=8&through=000108")).json(), {through: "108", next: null, changes: backlog.slice(3)});
  assert.deepEqual(await (await get("?after=108&through=108")).json(), {through: "108", next: null, changes: []});
  assert.deepEqual(await (await get("?after=108")).json(), {changes: [subsequent]});
  assert.equal((await get("?after=108&through=108", capture.token)).status, 403);
  assert.equal((await get("?after=109&through=108")).status, 400);
  assert.equal((await get("?after=5&through=-1")).status, 400);
  assert.equal((await get("?after=5&through=108&through=109")).status, 400);
  const ahead = await get("?after=110&through=110");
  assert.equal(ahead.status, 409);
  assert.deepEqual((await ahead.json()).details, {cursor: "109"});
  const aheadWithoutCheckpoint = await get("?after=9223372036854775807");
  assert.equal(aheadWithoutCheckpoint.status, 409);
  assert.deepEqual((await aheadWithoutCheckpoint.json()).details, {cursor: "109"});

  const sql = database(process.env.DATABASE_URL);
  t.after(() => sql.destroy());
  const missing = await sql("metis_changes").where({library: scope, cursor: "106"}).first();
  const currentFeed = await connect(token, "109");
  assert.deepEqual(await currentFeed.take(), {type: "ready", cursor: "109"});
  try {
    await sql("metis_changes").where({library: scope, cursor: "106"}).delete();
    for (const query of ["?after=105&through=108", "?after=105"]) {
      const gap = await get(query);
      assert.equal(gap.status, 409);
      assert.match((await gap.json()).error, /missing a receipt/i);
    }
    const broken = await connect(token, "105");
    assert.deepEqual(await broken.take(), {type: "ready", cursor: "105"});
    const outcome = await Promise.race([broken.close.then(([code]) => ({code})), broken.take()]);
    assert.deepEqual(outcome, {code: 1012});
    const newEdit = await writer.patch(item, randomUUID(), subsequent.revision, {title: "Current subscribers keep receiving edits"});
    assert.deepEqual(await currentFeed.take(), {type: "changes", cursor: newEdit.cursor, changes: [newEdit]});
  } finally { await sql("metis_changes").insert(missing); }

  const repaired = await connect(token, "105");
  assert.deepEqual(await repaired.take(), {type: "ready", cursor: "105"});
  const replay = await repaired.take();
  assert.equal(replay.cursor, "110");
  assert.deepEqual(replay.changes.slice(0, 4), [...backlog.slice(100), subsequent]);
});

test("a directory stall during WebSocket authentication leaves both feeds reconnectable", {timeout: 10000}, async t => {
  const scope = randomUUID(), token = randomUUID();
  const pending = Promise.withResolvers();
  const connections = [];
  const live = liveAdmission({gateway: 8, pending: 3, library: 4});
  const server = apiServer(() => pending.promise, {ready: async () => false, provider: null, discover: null, live});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    pending.resolve(null);
    for (const socket of connections) socket.terminate();
    await server.shutdown();
  });
  const origin = "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  async function closeCode(path, sendAuth) {
    const socket = new WebSocket(origin + path);
    connections.push(socket);
    await once(socket, "open");
    const closed = once(socket, "close");
    if (sendAuth) socket.send(JSON.stringify({type: "auth", token}));
    return (await closed)[0];
  }
  assert.deepEqual(await Promise.all([
    closeCode("/events", true),
    closeCode("/notes/" + randomUUID(), true),
    closeCode("/events", false)
  ]), [1013, 1013, 1008]);

  async function expectSlots(open, queued) {
    for (let i = 0; i < 50; i++) {
      const state = live.snapshot();
      if (state.open === open && state.pending === queued) return;
      await delay(20);
    }
    assert.fail("Authentication slots did not settle");
  }
  // Timed-out clients are gone, but their two directory requests still hold slots.
  await expectSlots(0, 2);
  const held = new WebSocket(origin + "/events");
  connections.push(held);
  await once(held, "open");
  const blocked = new WebSocket(origin + "/notes/" + randomUUID());
  connections.push(blocked);
  const [, response] = await once(blocked, "unexpected-response");
  assert.equal(response.statusCode, 429);
  response.resume();
  blocked.on("error", () => {});
  blocked.terminate();
  pending.resolve(null);
  await expectSlots(1, 1);
  const closed = once(held, "close");
  held.terminate();
  await closed;
  await expectSlots(0, 0);
});
