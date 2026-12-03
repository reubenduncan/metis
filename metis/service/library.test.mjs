import * as Y from "yjs";
import {WebSocket} from "ws";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp, rm, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {once} from "node:events";
import {openLibrary} from "./library.mjs";
import {api} from "./server.mjs";

test("headless client edits, retries and exports a portable citation across restart", async t => {
  const scope = randomUUID();
  const id = randomUUID();
  const token = randomUUID();
  const connection = process.env.DATABASE_URL;
  assert.ok(connection, "Set DATABASE_URL to a dedicated MySQL or PostgreSQL test database");
  const blobRoot = await mkdtemp(join(tmpdir(), "metis-blobs-"));
  t.after(() => rm(blobRoot, {recursive: true, force: true}));
  let library;
  let server;
  let origin;
  async function start() {
    library = await openLibrary(connection, scope);
    server = api(library, scope, token, blobRoot);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
  }
  async function stop() {
    if (server?.listening) await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    if (library) { await library.close(); library = null; }
  }
  t.after(stop);
  await start();
  async function request(path, method = "GET", body, key, credential = token) {
    return fetch(origin + "/v1/libraries/" + scope + "/" + path, {
      method, headers: {authorization: "Bearer " + credential, "content-type": "application/json",
        ...(key ? {"idempotency-key": key} : {})}, body: body && JSON.stringify(body)
    });
  }
  const key = randomUUID();
  const path = "items/" + id;
  const create = {baseRevision: 0, data: {type: "book", title: "First title", note: "private note"}};
  assert.equal((await request(path, "PUT", create, key, "wrong")).status, 401);
  const first = await request(path, "PUT", create, key);
  assert.equal(first.status, 200);
  const accepted = await first.json();
  assert.deepEqual(accepted, {id, revision: 1, cursor: "1"});
  await stop();
  await start();
  assert.deepEqual(await (await request(path, "PUT", create, key)).json(), accepted);
  const edit = {baseRevision: 1, data: {...create.data, title: "Revised title"}};
  assert.equal((await request(path, "PUT", edit, key)).status, 409);
  const replies = await Promise.all([1, 2].map(() => request(path, "PUT", edit, randomUUID())));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.equal((await (await request(path)).json()).data.title, "Revised title");
  assert.deepEqual((await (await request("changes?after=1")).json()).changes, [{id, revision: 2, cursor: "2"}]);
  const doc = {version: 1, style: "apa", styleVersion: "test", locale: "en", localeVersion: "test",
    clusters: [{id: randomUUID(), references: [{id, locator: "8"}]}]};
  const exportReply = await request("citations/export", "POST", doc);
  assert.equal(exportReply.status, 200);
  const transfer = await exportReply.json();
  const decoded = await (await request("citations/decode", "POST", transfer)).json();
  assert.deepEqual(decoded.clusters, doc.clusters);
  assert.deepEqual(decoded.items, [{id, type: "book", title: "Revised title"}]);
  const exec = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(), "metis-import-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const sqlite = join(dir, "zotero.sqlite");
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), sqlite]);
  const args = [importer("zotero.py"), sqlite, "--origin", randomUUID(), "--library", "1",
    "--destination", scope, "--api", origin];
  const env = {...process.env, METIS_TOKEN: token};
  const run = async extra => (await exec("python3", [...args, ...extra], {env})).stdout.trim()
    .split("\n").map(line => JSON.parse(line));
  const preview = await run(["--dry-run"]);
  assert.deepEqual(preview.at(-1), {accepted: 0, ready: 1, skipped: 1, failed: 0, collections: 2, memberships: 1, tags: 2, notes: 1, annotations: 1});
  assert.equal(preview[0].key, "MISS0001");
  for (let i = 0; i < 2; i++) assert.equal((await run([])).at(-1).accepted, 1);
  const importedChanges = (await (await request("changes?after=2")).json()).changes;
  assert.equal(importedChanges.length, 4);
  const record = (await (await request("items/" + importedChanges.find(entry => !entry.kind).id)).json()).data;
  const {collections} = await (await request("collections")).json();
  assert.equal(collections.length, 2);
  const parent = collections.find(entry => entry.name === "Research");
  const child = collections.find(entry => entry.name === "Field sources");
  assert.equal(child.parent, parent.id);
  const filtered = await (await request("items?" + new URLSearchParams({collection: child.id, tag: "GÉOLOGIE"}))).json();
  assert.deepEqual(filtered.items.map(item => item.id), [record.id]);
  assert.deepEqual(record.tags, ["Field work", "Géologie"]);
  assert.deepEqual(record.zotero.tags, [{label: "Field work", type: 1}, {label: "Géologie", type: 0}]);
  const pdf = await readFile(join(dir, "storage", "FILE0001", "example.pdf"));
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const hash = createHash("sha256").update(pdf).digest("hex");
  assert.equal(record.attachments[0].sha256, hash);
  const [note] = record.zotero.notes;
  assert.equal(note.title, "Field journal");
  assert.equal(note.text, "First & second\nConclusion");
  assert.match(note.html, /<script>/);
  const [annotation] = record.attachments[0].annotations;
  assert.equal(annotation.key, "MARK0001");
  assert.equal(annotation.comment, "Field remark");
  assert.deepEqual(JSON.parse(annotation.position), {pageIndex: 0, rects: [[1, 2, 10, 15]]});
  const download = await request("blobs/" + hash);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdf);
  const wrong = "0".repeat(64);
  assert.equal((await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + wrong, {
    method: "PUT", headers: {authorization: "Bearer " + token}, body: pdf
  })).status, 422);
  assert.equal((await request("blobs/" + wrong)).status, 404);
  const catalog = await (await request("citations/styles")).json();
  const anchored = await (await request("citations/export", "POST", {...doc, styleVersion: catalog.styleVersion,
    localeVersion: catalog.localeVersion, locale: "en-US", clusters: [{id: "anchor", references: [{id: record.id}]}]})).json();
  const refreshed = await (await request("citations/refresh", "POST", {markers: [anchored.marker, anchored.marker]})).json();
  assert.deepEqual(refreshed.repaired, [1]);
  assert.equal(refreshed.occurrences[0].id, "anchor");
  assert.notEqual(refreshed.occurrences[1].id, "anchor");
  assert.equal(refreshed.bibliography.length, 1);
  assert.equal(record.title, "Études");
  assert.equal(record.zotero.key, "ITEM0123");
  assert.deepEqual(record.author, [{literal: "Équipe"}, {family: "Li", given: "Ada"}]);

  // Upgrading a previously imported item keeps manually corrected metadata.
  const legacyOrigin = randomUUID();
  const deriveId = "import sys, uuid;print(uuid.uuid5(uuid.UUID(sys.argv[1]), '1/ITEM0123'))";
  const legacyId = (await exec("python3", ["-c", deriveId, legacyOrigin])).stdout.trim();
  const previous = structuredClone(record);
  previous.id = legacyId;
  previous.title = "Locally corrected title";
  previous.zotero.origin = legacyOrigin;
  delete previous.zotero.notes;
  delete previous.zotero.tags;
  previous.tags = ["Local tag"];
  for (const attachment of previous.attachments) delete attachment.annotations;
  assert.equal((await request("items/" + legacyId, "PUT", {baseRevision: 0, data: previous}, randomUUID())).status, 200);
  const legacyArgs = args.map((value, index) => args[index - 1] === "--origin" ? legacyOrigin : value);
  for (let i = 0; i < 2; i++) {
    const result = (await exec("python3", [...legacyArgs], {env})).stdout.trim().split("\n");
    assert.equal(JSON.parse(result.at(-1)).accepted, 1);
  }
  const migrated = await (await request("items/" + legacyId)).json();
  assert.equal(migrated.revision, 2);
  assert.equal(migrated.data.title, "Locally corrected title");
  assert.deepEqual(migrated.data.tags, ["Local tag", "Field work", "Géologie"]);
  assert.deepEqual(migrated.data.zotero.notes.map(note => note.key), ["NOTE0001"]);
  assert.deepEqual(migrated.data.attachments[0].annotations.map(mark => mark.key), ["MARK0001"]);
});

test("HTTP note merges are durable and idempotent with scoped credentials", async t => {
  const scope = randomUUID(), note = randomUUID(), owner = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(library, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const members = await Promise.all(["reader", "editor", "capture"].map(role => library.members.issue({name: role, role})));
  const [reader, editor, capture] = members;
  const address = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/notes/" + note;
  const request = (token, body) => fetch(address, {method: body === undefined ? "GET" : "PUT",
    headers: {authorization: "Bearer " + token, "content-type": "application/json"}, body: JSON.stringify(body)});
  const doc = new Y.Doc(), remote = new Y.Doc();
  t.after(() => { doc.destroy(); remote.destroy(); });
  doc.getText("body").insert(0, "A note written by an agent");
  const bytes = {update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")};
  assert.deepEqual(await (await request(reader.token)).json(), {revision: 0, snapshot: "AAA="});
  assert.equal((await request(capture.token)).status, 403);
  assert.equal((await request(reader.token, bytes)).status, 403);
  assert.equal((await request(editor.token, {update: bytes.update + "!"})).status, 400);
  assert.equal((await request(editor.token, {update: Buffer.alloc(256 * 1024 + 1).toString("base64")})).status, 400);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(editor.token, bytes);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {revision: 1});
  }
  await library.members.revoke(editor.id);
  assert.equal((await request(editor.token, bytes)).status, 401);
  const persisted = await library.note(note);
  assert.equal(persisted.revision, 1);
  Y.applyUpdate(remote, Buffer.from(persisted.snapshot, "base64"));
  assert.equal(remote.getText("body").toString(), "A note written by an agent");
});

test("independent gateways converge offline note edits and recover the document after restart", {timeout: 20000}, async () => {
  const scope = randomUUID(), note = randomUUID(), token = randomUUID();
  const gateways = [];
  const clients = [];
  const docs = [new Y.Doc(), new Y.Doc()];
  async function gateway() {
    const db = await openLibrary(process.env.DATABASE_URL, scope);
    const server = api(db, scope, token);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    gateways.push({db, server});
    return "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/notes/" + note;
  }
  async function connect(url, credential) {
    const ws = new WebSocket(url);
    clients.push(ws);
    const queue = [];
    let signal;
    ws.on("message", raw => { queue.push(JSON.parse(raw)); signal?.(); });
    await once(ws, "open");
    ws.send(JSON.stringify({type: "auth", token: credential}));
    return {
      ws,
      async until(predicate) {
        const deadline = Date.now() + 4500;
        while (Date.now() < deadline) {
          while (queue.length) {
            const message = queue.shift();
            if (predicate(message)) return message;
          }
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 100);
            signal = () => { clearTimeout(timer); resolve(); };
          });
          signal = undefined;
        }
        throw new Error("Timed out waiting for note message");
      }
    };
  }
  const snapshot = msg => msg.type === "snapshot";
  const apply = (doc, msg) => Y.applyUpdate(doc, Buffer.from(msg.snapshot, "base64"));
  try {
    const first = await gateway(), second = await gateway();
    const denied = await connect(first, "invalid");
    assert.equal((await once(denied.ws, "close"))[0], 1008);
    const editors = await Promise.all([connect(first, token), connect(second, token)]);
    for (let i = 0; i < 2; i++) {
      apply(docs[i], await editors[i].until(snapshot));
      docs[i].getText("body").insert(0, ["alpha", "beta"][i]);
    }
    // Both edits were made against the same empty snapshot.
    for (const i of [1, 0]) {
      editors[i].ws.send(JSON.stringify({type: "update", update: Buffer.from(Y.encodeStateAsUpdate(docs[i])).toString("base64")}));
      await editors[i].until(msg => msg.type === "ack");
    }
    for (let i = 0; i < 2; i++) {
      apply(docs[i], await editors[i].until(msg => snapshot(msg) && msg.revision >= 2));
    }
    const body = docs[0].getText("body").toString();
    assert.ok(body === "alphabeta" || body === "betaalpha");
    assert.equal(docs[1].getText("body").toString(), body);
    const fresh = await connect(await gateway(), token);
    const restored = new Y.Doc();
    apply(restored, await fresh.until(snapshot));
    assert.equal(restored.getText("body").toString(), body);
  } finally {
    for (const ws of clients) ws.terminate();
    for (const {server, db} of gateways) {
      await new Promise(resolve => server.close(resolve));
      await db.close();
    }
  }
});
