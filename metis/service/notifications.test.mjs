import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {api} from "./server.mjs";

async function until(check, description, timeout = 4000) {
  const end = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(15);
  } while (performance.now() < end);
  assert.fail("Timed out waiting for " + description);
}

test("PostgreSQL wakes both live feeds after commit and reconciles missed signals and listener restarts", {
  skip: (!/^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ||
    process.env.METIS_POSTGRES_NOTIFICATIONS === "0") && "Requires a direct PostgreSQL test database",
  timeout: 20000
}, async t => {
  const scope = randomUUID(), token = randomUUID(), item = randomUUID(), note = randomUUID();
  const connection = new URL(process.env.DATABASE_URL);
  const label = "metis-notify-test-" + scope;
  connection.searchParams.set("application_name", label);
  const reader = await openLibrary(connection.href, scope);
  const writer = await openLibrary(process.env.DATABASE_URL, scope);
  const sql = database(process.env.DATABASE_URL);
  const sockets = [], deliveries = [];
  const observe = reader.observe;
  let droppingChanges = false, eventReads = 0, noteReads = 0;
  const readEvents = reader.changes, readRevisions = reader.noteRevisions;
  let gate;
  reader.changes = async (...args) => {
    eventReads++;
    const receipts = await readEvents(...args);
    if (gate && receipts.some(receipt => receipt.cursor === "1")) {
      const pending = gate;
      gate = undefined;
      pending.started.resolve();
      await pending.release.promise;
    }
    return receipts;
  };
  reader.noteRevisions = (...args) => { noteReads++; return readRevisions(...args); };
  reader.observe = receive => observe((kind, noteId) => {
    deliveries.push({kind, noteId});
    if (!droppingChanges || kind !== "changes") receive(kind, noteId);
  });
  const server = api(reader, scope, token, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const held = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  const doc = new Y.Doc();
  t.after(async () => {
    held.release.resolve();
    doc.destroy();
    for (const socket of sockets) socket.terminate();
    await server.shutdown();
    await Promise.all([reader.close(), writer.close(), sql.destroy()]);
  });
  const origin = "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  async function open(path) {
    const ws = new WebSocket(origin + path);
    sockets.push(ws);
    const frames = [];
    ws.on("message", bytes => frames.push(JSON.parse(bytes.toString())));
    await once(ws, "open");
    ws.send(JSON.stringify({type: "auth", token}));
    return {ws, frames};
  }
  const events = await open("/events"), notes = await open("/notes/" + note);
  const listeners = () => sql("pg_stat_activity").where({application_name: label, query: "LISTEN metis_live_v1"}).pluck("pid");
  await until(() => events.frames.some(frame => frame.type === "ready") && notes.frames.some(frame => frame.revision === 0) &&
    deliveries.some(delivery => delivery.kind === "resync"), "feed subscriptions");
  await until(async () => (await listeners()).length === 1, "the shared listener session");
  const [firstPid] = await listeners();

  await delay(80);
  const initialReads = [eventReads, noteReads];
  await delay(700);
  assert.ok(eventReads - initialReads[0] <= 1, "Idle PostgreSQL event streams used fast polling");
  assert.ok(noteReads - initialReads[1] <= 1, "Idle PostgreSQL notes used fast polling");
  deliveries.length = 0;
  const rolledBack = new Error("rollback");
  await assert.rejects(sql.transaction(async tx => {
    await tx("metis_changes").insert({library: scope, cursor: "1", request_id: randomUUID(),
      digest: "a".repeat(64), result: JSON.stringify({id: item, cursor: "1"})});
    await delay(65);
    assert.equal(deliveries.length, 0);
    throw rolledBack;
  }), error => error === rolledBack);

  gate = held;
  await writer.put(item, randomUUID(), 0, {type: "book", title: "First edit"});
  await Promise.race([held.started.promise, delay(900, null, {ref: false}).then(() => assert.fail("No immediate SQL catch-up"))]);
  await writer.patch(item, randomUUID(), 1, {title: "Second edit"});
  doc.getText("body").insert(0, "Committed note");
  await writer.mergeNote(note, Buffer.from(Y.encodeStateAsUpdate(doc)));
  await until(() => deliveries.filter(delivery => delivery.kind === "changes").length === 4 &&
    deliveries.some(delivery => delivery.kind === "notes" && delivery.noteId === note), "committed change and note notifications", 900);
  held.release.resolve();
  await until(() => events.frames.some(frame => frame.type === "changes" && frame.cursor === "2") &&
    notes.frames.some(frame => frame.revision === 1), "both live feeds to catch up", 900);
  assert.deepEqual(events.frames.flatMap(frame => frame.changes ?? []).map(receipt => receipt.cursor), ["1", "2"]);

  droppingChanges = true;
  const missed = await writer.patch(item, randomUUID(), 2, {title: "Missed hint"});
  await until(() => events.frames.some(frame => frame.cursor === missed.cursor), "periodic durable reconciliation", liveRecheckMs + 1000);
  droppingChanges = false;
  const terminated = await sql.raw("SELECT pg_terminate_backend(?) AS stopped", [firstPid]);
  assert.equal(terminated.rows[0].stopped, true);
  const during = await writer.patch(item, randomUUID(), 3, {title: "Listener restarting"});
  await until(async () => (await listeners()).some(pid => pid !== firstPid), "replacement listener");
  await until(() => events.frames.some(frame => frame.cursor === during.cursor), "a receipt written during reconnection");
  const docState = doc.getText("body");
  docState.insert(docState.length, " after restart");
  await writer.mergeNote(note, Buffer.from(Y.encodeStateAsUpdate(doc)));
  await until(() => notes.frames.some(frame => frame.revision === 2), "new notes through the restored listener", 900);

  for (const socket of sockets) {
    const closed = once(socket, "close");
    socket.close();
    await closed;
  }
  await until(async () => !(await listeners()).length, "idle listener cleanup");
});
