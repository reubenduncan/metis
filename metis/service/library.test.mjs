import * as Y from "yjs";
import {WebSocket} from "ws";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdir, mkdtemp, rename, rm, readFile, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {on, once} from "node:events";
import {createServer} from "node:http";
import {setTimeout as delay} from "node:timers/promises";
import {database} from "./database.mjs";
import {libraryContext} from "./context.mjs";
import {libraryStore, openLibrary} from "./library.mjs";
import {memberAuthenticator, tokenDigest} from "./members.mjs";
import {api, apiServer} from "./server.mjs";
import {backup, restore} from "./backup.mjs";
import {uploadAdmission} from "./upload-admission.mjs";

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
  let legacyZoteroGateway = false;
  async function start() {
    library = await openLibrary(connection, scope);
    server = api(library, scope, token, blobRoot);
    const [handler] = server.listeners("request");
    server.removeListener("request", handler);
    server.on("request", (req, res) => {
      if (legacyZoteroGateway && req.method === "POST" && (req.url.endsWith("/annotations/zotero") || req.url.endsWith("/reuse"))) {
        res.writeHead(404, {"content-type": "application/json"}).end(JSON.stringify({error: "Unknown route"}));
        return;
      }
      void handler(req, res);
    });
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
  legacyZoteroGateway = true;
  const archived = (await run([])).at(-1);
  assert.equal(archived.accepted, 1);
  assert.equal(archived.sharedAnnotations, undefined);
  legacyZoteroGateway = false;
  for (let i = 0; i < 2; i++) {
    const report = (await run([])).at(-1);
    assert.equal(report.accepted, 1);
    assert.equal(report.sharedAnnotations, 1);
  }
  const importedChanges = (await (await request("changes?after=2")).json()).changes;
  assert.equal(importedChanges.length, 5);
  assert.equal(importedChanges.filter(change => change.kind === "zotero-annotations").length, 1);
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
  const {annotations} = await (await request("items/" + record.id + "/annotations?attachment=" + hash)).json();
  assert.deepEqual(annotations, [{id: annotation.id, item: record.id, attachment: hash, page: 1,
    revision: 1, kind: "highlight", quote: "Selected passage", comment: "Field remark", rects: [[1, 2, 10, 15]]}]);
  const zoteroItem = "zotero-links?" + new URLSearchParams({url: "zotero://select/library/items/ITEM0123"});
  const zoteroMark = "zotero-links?" + new URLSearchParams({url: "zotero://open-pdf/library/items/FILE0001?page=2&annotation=MARK0001"});
  assert.deepEqual(await (await request(zoteroItem)).json(), {library: scope, reference: record.id});
  assert.deepEqual(await (await request(zoteroMark)).json(),
    {library: scope, reference: record.id, attachment: hash, page: 2, annotation: annotation.id});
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
  delete previous.zotero.libraryType;
  delete previous.zotero.notes;
  delete previous.zotero.tags;
  previous.tags = ["Local tag"];
  for (const attachment of previous.attachments) delete attachment.annotations;
  assert.equal((await request("items/" + legacyId, "PUT", {baseRevision: 0, data: previous}, randomUUID())).status, 200);
  assert.equal((await request(zoteroItem)).status, 409);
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
  const {annotations: [legacyMark]} = await (await request("items/" + legacyId + "/annotations?attachment=" + hash)).json();
  assert.equal(legacyMark.id, migrated.data.attachments[0].annotations[0].id);
});

test("Zotero import retries transient gateway failures and replays committed writes with lost replies", {timeout: 30000}, async t => {
  const [scope, token, sourceId] = Array.from({length: 3}, randomUUID);
  const dir = await mkdtemp(join(tmpdir(), "metis-retried-import-"));
  const sqlite = join(dir, "zotero.sqlite"), managed = join(dir, "managed");
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), managed);
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const paths = new Map();
  let injectFailures = true;
  const proxy = createServer(async (req, res) => {
    try {
      const body = Buffer.concat(await req.toArray());
      const requests = paths.get(req.url) ?? [];
      requests.push({key: req.headers["idempotency-key"], body});
      paths.set(req.url, requests);
      const first = injectFailures && requests.length === 1;
      if (first && /\/collections\/[^/]+$/.test(req.url)) return res.writeHead(503, {"retry-after": "0"}).end();
      if (first && req.url.includes("/blobs/")) return res.writeHead(429, {"retry-after": "0"}).end();
      if (first && /\/collections\/[^/]+\/items\//.test(req.url)) {
        return res.writeHead(504, {"retry-after": "Wed, 01 Jan 2020 00:00:00 GMT"}).end();
      }
      const response = await fetch(endpoint + req.url, {method: req.method,
        headers: {authorization: req.headers.authorization, "idempotency-key": req.headers["idempotency-key"] ?? "",
          "content-type": req.headers["content-type"]}, body: req.method !== "GET" ? body : undefined});
      const result = Buffer.from(await response.arrayBuffer());
      if (first && response.ok && /\/items\/[^/]+$/.test(req.url)) return res.destroy();
      res.writeHead(response.status, {"content-type": response.headers.get("content-type"), "content-length": result.length});
      res.end(first && response.ok && req.url.endsWith("/annotations/zotero") ? result.subarray(0, 4) : result);
    } catch { res.destroy(); }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await server.shutdown();
    await library.close();
    await rm(dir, {recursive: true, force: true});
  });

  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), sqlite]);
  const run = async () => {
    const {stdout} = await exec("python3", [importer("zotero.py"), sqlite, "--origin", sourceId, "--library", "1",
      "--destination", scope, "--api", "http://127.0.0.1:" + proxy.address().port], {env: {...process.env, METIS_TOKEN: token}})
      .catch(error => assert.fail(error.stdout || error.message));
    return JSON.parse(stdout.trim().split("\n").at(-1));
  };
  const report = await run();
  assert.deepEqual([report.accepted, report.failed, report.collections, report.memberships, report.sharedAnnotations], [1, 0, 2, 1, 1]);
  assert.equal(paths.size, 7);
  for (const [path, requests] of paths) {
    assert.equal(requests.length, 2, path);
    assert.deepEqual(requests[0], requests[1], path);
  }
  const {items: [item]} = await library.list(null, "");
  assert.equal(item.revision, 1);
  const record = await library.get(item.id);
  const [pdf] = record.data.attachments;
  assert.deepEqual(await readFile(join(managed, scope, pdf.sha256)), await readFile(join(dir, "storage", "FILE0001", "example.pdf")));
  assert.equal((await library.annotations.list(item.id, {attachment: pdf.sha256})).annotations.length, 1);
  const changes = await library.changes("0");
  assert.equal(changes.length, 5);
  assert.equal(await library.changeCursor(), changes.at(-1).cursor);

  await library.patch(item.id, randomUUID(), item.revision, {title: "Reviewed after import"});
  const checkpoint = await library.changeCursor();
  const uploadPath = [...paths.keys()].find(path => path.endsWith("/blobs/" + pdf.sha256));
  injectFailures = false;
  assert.deepEqual(await run(), report);
  assert.equal(paths.get(uploadPath).length, 2);
  assert.equal(await library.changeCursor(), checkpoint);
  assert.deepEqual((await library.list(null, "")).items.map(({id, title}) => ({id, title})), [{id: item.id, title: "Reviewed after import"}]);
});

test("Zotero import overlaps independent references with bounded work and resumes the same records", {timeout: 30000}, async t => {
  const [scope, token, sourceId] = Array.from({length: 3}, randomUUID);
  const dir = await mkdtemp(join(tmpdir(), "metis-parallel-import-"));
  const sqlite = join(dir, "zotero.sqlite"), managed = join(dir, "managed");
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), managed);
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  const [handle] = server.listeners("request");
  server.removeListener("request", handle);
  const base = `/v1/libraries/${scope}`;
  const path = new RegExp(`^${base}/items/[^/]+$`);
  let pending = 0, peak = 0, writes = 0, firstInFlight = false, advancedWhileFirstPending = false;
  let files = 0, uploads = 0, peakUploads = 0;
  let deniedWrites = 0, denyWrites = false;
  server.on("request", async (req, res) => {
    if (req.method === "PUT" && req.url.startsWith(base + "/blobs/")) {
      files++;
      peakUploads = Math.max(peakUploads, ++uploads);
      res.once("finish", () => uploads--);
      await delay(75);
      return handle(req, res);
    }
    if (req.method !== "PUT" || !path.test(req.url)) return handle(req, res);
    if (denyWrites) {
      deniedWrites++;
      return res.writeHead(403).end();
    }
    const first = ++writes === 1;
    if (first) firstInFlight = true;
    if (writes > 4 && firstInFlight) advancedWhileFirstPending = true;
    peak = Math.max(peak, ++pending);
    res.once("finish", () => {
      pending--;
      if (first) firstInFlight = false;
    });
    await delay(first ? 1200 : 75);
    return handle(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(dir, {recursive: true, force: true}); });

  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), sqlite]);
  const seed = `
from pathlib import Path
import sqlite3, sys
storage = Path(sys.argv[1]).parent / "storage"
pdf = (storage / "FILE0001" / "example.pdf").read_bytes()
with sqlite3.connect(sys.argv[1]) as db:
    for number in range(100, 112):
        db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES(?,1,1,?)", (number, f"LOAD{number:04}"))
        db.execute("INSERT INTO itemDataValues(valueID,value) VALUES(?,?)", (number, f"Research source {number}"))
        db.execute("INSERT INTO itemData VALUES(?,1,?)", (number, number))
        db.execute("INSERT INTO collectionItems VALUES(2,?,?)", (number, number))
        if number < 103:
            child, key = number + 100, f"FILE{number:04}"
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES(?,2,1,?)", (child, key))
            db.execute("INSERT INTO itemAttachments(itemID,parentItemID,linkMode,path,contentType) "
                       "VALUES(?,?,0,'storage:example.pdf','application/pdf')", (child, number))
            folder = storage / key
            folder.mkdir()
            (folder / "example.pdf").write_bytes(pdf + f"\\n% Attachment {number}\\n".encode())
`;
  await exec("python3", ["-c", seed, sqlite]);
  const args = [importer("zotero.py"), sqlite, "--origin", sourceId, "--library", "1", "--destination", scope,
    "--api", "http://127.0.0.1:" + server.address().port];
  const run = async () => JSON.parse((await exec("python3", args, {env: {...process.env, METIS_TOKEN: token}})).stdout.trim().split("\n").at(-1));
  const report = await run();
  assert.deepEqual([report.accepted, report.failed, report.memberships, report.sharedAnnotations], [13, 0, 13, 1]);
  assert.equal(peak, 4);
  assert.equal(advancedWhileFirstPending, true);
  assert.equal(writes, 13);
  assert.deepEqual([files, peakUploads], [4, 1]);
  const {collections} = await library.collections.list(null);
  const child = collections.find(entry => entry.name === "Field sources");
  const before = await library.list(null, "", {collection: child.id});
  assert.equal(before.items.length, 13);
  const imported = before.items.find(item => item.title === "Études");
  await library.patch(imported.id, randomUUID(), imported.revision, {title: "Reviewed source"});
  const checkpoint = await library.changeCursor();
  assert.deepEqual(await run(), report);
  assert.equal(files, 4, "a repeat import sends no attachment bodies already verified at the destination");
  assert.equal(await library.changeCursor(), checkpoint);
  assert.deepEqual((await library.list(null, "", {collection: child.id})).items, before.items.map(item =>
    item.id === imported.id ? {...item, title: "Reviewed source", revision: item.revision + 1} : item));

  const {data} = await library.get(imported.id);
  const [{sha256, size}] = data.attachments;
  const file = join(managed, scope, sha256);
  const url = `http://127.0.0.1:${server.address().port}${base}/blobs/${sha256}/reuse`;
  const confirm = (bytes = size, credential = token) => fetch(url, {method: "POST",
    headers: {authorization: "Bearer " + credential, "content-type": "application/json"}, body: JSON.stringify({size: bytes})});
  const reader = await library.members.issue({name: "Read only", role: "reader"});
  assert.equal((await confirm(size, reader.token)).status, 403);
  assert.equal((await confirm(size + 1)).status, 409);
  assert.deepEqual(await (await confirm()).json(), {digest: sha256, size, reused: true});
  const contents = await readFile(file);
  const corrupted = Buffer.from(contents);
  corrupted[0] ^= 0xff;
  await writeFile(file, corrupted);
  assert.equal((await confirm()).status, 409, "matching length is insufficient to reuse a damaged PDF");
  await writeFile(file, contents);

  denyWrites = true;
  await assert.rejects(run(), error => {
    const report = JSON.parse(error.stdout.trim().split("\n").at(-1));
    assert.equal(report.accepted, 0);
    assert.equal(report.failed, deniedWrites);
    return error.code === 1;
  });
  assert.ok(deniedWrites >= 1 && deniedWrites <= 4);
  assert.equal(await library.changeCursor(), checkpoint);
});

test("Zotero import materializes relocated linked files and repairs incomplete imports in place", {timeout: 30000}, async t => {
  const connection = process.env.DATABASE_URL;
  const scope = randomUUID(), token = randomUUID(), originId = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "metis-linked-import-"));
  const blobs = join(dir, "managed");
  const db = await openLibrary(connection, scope);
  const limits = {gateway: {count: 2, bytes: 128 * 1024 * 1024}, library: {count: 1, bytes: 128 * 1024 * 1024}};
  const context = libraryContext(db, scope, tokenDigest(token), blobs);
  let unverified;
  const put = context.blobs.put;
  context.blobs.put = (sha, ...args) => put(unverified && sha === unverified ? "0".repeat(64) : sha, ...args);
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null,
    admission: uploadAdmission(limits)});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); await rm(dir, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const root = join(dir, "linked base"), windows = join(dir, "Windows copy"), mac = join(dir, "Mac copy"), broad = join(dir, "broader mapping");
  const source = join(dir, "zotero.sqlite");
  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), source, "--linked"]);
  const pdf = await readFile(join(dir, "storage", "FILE0001", "example.pdf"));
  const makePdf = label => Buffer.concat([pdf, Buffer.from("\n% " + label + "\n")]);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const linked = {
    ABS00001: [join(windows, "Windows.pdf"), makePdf("Mapped Windows file " + "x".repeat(1024))],
    MAC00001: [join(mac, "Apple.pdf"), makePdf("Mapped POSIX file")],
    REL00001: [join(root, "boxes", "relative.pdf"), makePdf("Relative file")],
    LATE0001: [join(root, "incoming", "later.pdf"), makePdf("Later recovered file")]
  };
  for (const folder of [join(root, "boxes"), join(root, "incoming"), windows, mac, join(broad, "Papers")]) {
    await mkdir(folder, {recursive: true});
  }
  const outside = makePdf("Outside selected folders");
  await writeFile(join(dir, "outside.pdf"), outside);
  await writeFile(join(broad, "Papers", "Windows.pdf"), outside);
  await symlink(dir, join(root, "portal"), process.platform === "win32" ? "junction" : "dir");
  for (const [key, [path, bytes]] of Object.entries(linked)) if (key !== "LATE0001") await writeFile(path, bytes);
  const args = [importer("zotero.py"), source, "--origin", originId, "--library", "1", "--destination", scope, "--api", origin];
  const env = {...process.env, METIS_TOKEN: token};
  const parse = result => result.trim().split("\n").map(line => JSON.parse(line));
  const run = async extra => parse((await exec("python3", [...args, ...extra], {env})).stdout);
  const map = ["--linked-root", root, "--map-linked-root", "D:\\Lab", broad,
    "--map-linked-root", "D:\\Lab\\Papers", windows, "--map-linked-root", "/OldMac/Papers", mac];
  const request = sha => fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha, {headers: {authorization: "Bearer " + token}});
  const initialImport = (await run([])).at(-1);
  assert.equal(initialImport.accepted, 1);
  assert.equal(initialImport.sharedAnnotations, 1);
  const [item] = (await db.list(null, "")).items;
  const original = await db.get(item.id);
  assert.equal(original.data.attachments.find(file => file.key === "ABS00001").status, "requires relink");
  const localFile = {name: "Added in Metis.pdf", sha256: digest(pdf)};
  await db.patch(item.id, randomUUID(), original.revision, {title: "Edited locally", tags: ["Local"],
    attachments: [...original.data.attachments, localFile]});
  const preview = await run([...map, "--dry-run"]);
  assert.equal(preview.at(-1).ready, 1);
  assert.equal((await request(digest(linked.ABS00001[1]))).status, 404);
  assert.equal((await db.get(item.id)).revision, 2);

  limits.library.bytes = pdf.length + 100;
  unverified = digest(linked.MAC00001[1]);
  const partial = await run(map).then(() => assert.fail("A rejected file must be reported"), error => {
    assert.equal(error.code, 1);
    return parse(error.stdout);
  });
  assert.equal(partial.at(-1).accepted, 1);
  assert.equal(partial.at(-1).failed, 2);
  assert.deepEqual(partial.filter(row => typeof row.failed === "string"), [
    {key: "ABS00001", failed: "file exceeds the destination upload limit"},
    {key: "MAC00001", failed: "the destination could not verify the file checksum"}
  ]);
  const incomplete = await db.get(item.id);
  const rejected = incomplete.data.attachments.find(file => file.key === "ABS00001");
  assert.equal(rejected.status, "file exceeds the destination upload limit");
  assert.equal(rejected.sha256, undefined);
  assert.equal(rejected.annotations[0].comment, "Keep this highlight");
  assert.equal(incomplete.data.attachments.find(file => file.key === "MAC00001").sha256, undefined);
  assert.deepEqual(Buffer.from(await (await request(digest(linked.REL00001[1]))).arrayBuffer()), linked.REL00001[1]);
  assert.equal((await request(digest(linked.ABS00001[1]))).status, 404);
  assert.equal((await request(unverified)).status, 404);
  assert.deepEqual(await db.annotations.list(item.id, {attachment: digest(linked.ABS00001[1])}).then(result => result.annotations), []);

  limits.library.bytes = limits.gateway.bytes;
  unverified = undefined;
  const report = await run(map);
  assert.equal(report.at(-1).accepted, 1);
  assert.equal(report.at(-1).sharedAnnotations, 2);
  const skipped = Object.fromEntries(report.slice(0, -1).map(row => [row.key, row.skipped]));
  assert.deepEqual(skipped, {ESC00001: "invalid linked location", ESC00002: "invalid linked location",
    LATE0001: "missing linked file", LINK0001: "missing linked file", MISS0001: "missing managed file", OUT00001: "requires relink"});
  const repaired = await db.get(item.id);
  assert.equal(repaired.data.title, "Edited locally");
  assert.deepEqual(repaired.data.tags, ["Local"]);
  assert.deepEqual(repaired.data.attachments.at(-1), localFile);
  assert.equal(repaired.data.attachments.find(file => file.key === "ABS00001").annotations[0].comment, "Keep this highlight");
  const shared = await db.annotations.list(item.id, {attachment: digest(linked.ABS00001[1])});
  assert.equal(shared.annotations[0].comment, "Keep this highlight");
  const zoteroPdfUrl = "zotero://open-pdf/library/items/ABS00001?annotation=MARK0002";
  const resolvedZoteroPdf = {library: scope, reference: item.id, attachment: digest(linked.ABS00001[1]), page: 1,
    annotation: shared.annotations[0].id};
  assert.deepEqual(await db.zoteroLink(zoteroPdfUrl), resolvedZoteroPdf);
  assert.equal(await db.annotations.list(item.id, {attachment: digest(linked.LATE0001[1])}).then(result => result.annotations.length), 0);
  assert.ok(repaired.data.attachments.every(file => !Object.hasOwn(file, "path")));
  assert.doesNotMatch(JSON.stringify(repaired), /OldMac|[dD]:\\\\Lab|linked base/);
  assert.equal((await request(digest(outside))).status, 404);
  for (const [key, [, bytes]] of Object.entries(linked)) {
    if (key === "LATE0001") continue;
    assert.equal(repaired.data.attachments.find(file => file.key === key).sha256, digest(bytes));
    assert.deepEqual(Buffer.from(await (await request(digest(bytes))).arrayBuffer()), bytes);
  }
  for (const command of [map, []]) assert.equal((await run(command)).at(-1).accepted, 1);
  assert.equal((await db.get(item.id)).revision, repaired.revision);

  await writeFile(...linked.LATE0001);
  await mkdir(join(dir, "storage", "MISS0001"));
  await writeFile(join(dir, "storage", "MISS0001", "missing.pdf"), pdf);
  assert.equal((await run(map)).at(-1).sharedAnnotations, 3);
  const restoredFiles = await db.get(item.id);
  assert.equal(restoredFiles.data.attachments.find(file => file.key === "LATE0001").sha256, digest(linked.LATE0001[1]));
  const late = await db.annotations.list(item.id, {attachment: digest(linked.LATE0001[1])});
  assert.deepEqual(late.annotations.map(({kind, page, comment}) => ({kind, page, comment})),
    [{kind: "page-note", page: 1, comment: "Source note on a late file"}]);
  assert.equal(restoredFiles.data.attachments.find(file => file.key === "MISS0001").sha256, digest(pdf));
  await writeFile(linked.ABS00001[0], makePdf("Different contents at the same path"));
  await assert.rejects(run(map), error => parse(error.stdout).some(row => row.failed?.includes("different file contents")));
  assert.deepEqual(await db.get(item.id), restoredFiles);

  await rename(root, join(dir, "offline linked files"));
  if (process.env.RESTORE_DATABASE_URL) {
    const archive = join(dir, "portable"), destination = join(dir, "restored");
    await backup(connection, scope, blobs, archive);
    await restore(process.env.RESTORE_DATABASE_URL, scope, destination, archive);
    const copy = await openLibrary(process.env.RESTORE_DATABASE_URL, scope);
    try {
      assert.deepEqual(await copy.get(item.id), restoredFiles);
      assert.deepEqual(await copy.zoteroLink(zoteroPdfUrl), resolvedZoteroPdf);
      for (const [, bytes] of Object.values(linked)) {
        assert.deepEqual(await readFile(join(destination, scope, digest(bytes))), bytes);
      }
      assert.deepEqual(await copy.annotations.list(item.id, {attachment: digest(linked.LATE0001[1])}), late);
    } finally { await copy.close(); }
  }
});

test("standalone Zotero notes and files survive collaborative edits, reimport and restore", {timeout: 30000}, async t => {
  const connection = process.env.DATABASE_URL;
  const scope = randomUUID(), token = randomUUID(), originId = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "metis-standalone-import-"));
  const managed = join(dir, "managed");
  const db = await openLibrary(connection, scope);
  const server = api(db, scope, token, managed, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); await rm(dir, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const sqlite = join(dir, "zotero.sqlite");
  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), sqlite, "--standalone"]);
  const keys = ["SOLO0001", "SOLOPDF1", "KEEPNOTE", "SOLOIMG1", "SOLOMARK"];
  const deriveIds = "import sys,uuid;print(*[uuid.uuid5(uuid.UUID(sys.argv[1]), '1/'+key) for key in sys.argv[2:]])";
  const [noteId, fileId, keptId, imageId, annotationId] =
    (await exec("python3", ["-c", deriveIds, originId, ...keys])).stdout.trim().split(" ");
  const args = [importer("zotero.py"), sqlite, "--origin", originId, "--library", "1",
    "--destination", scope, "--api", origin];
  const run = async extra => (await exec("python3", [...args, ...extra], {env: {...process.env, METIS_TOKEN: token}}))
    .stdout.trim().split("\n").map(line => JSON.parse(line));
  const request = (path, body) => fetch(origin + "/v1/libraries/" + scope + "/" + path, {
    method: body === undefined ? "GET" : "PUT",
    headers: {authorization: "Bearer " + token, "content-type": "application/json"}, body: JSON.stringify(body)
  });
  const readNote = async id => (await (await request("notes/" + id)).json());
  const putNote = async (id, update) => {
    const response = await request("notes/" + id, {update: Buffer.from(update).toString("base64")});
    assert.equal(response.status, 200);
    return response.json();
  };
  const doc = new Y.Doc(), keptDoc = new Y.Doc();
  t.after(() => { doc.destroy(); keptDoc.destroy(); });
  const preview = await run(["--dry-run"]);
  assert.deepEqual(preview, [{key: "MISS0001", skipped: "missing managed file"},
    {accepted: 0, ready: 4, skipped: 1, failed: 0, collections: 2, memberships: 3, tags: 4, notes: 4, annotations: 2}]);
  assert.deepEqual((await db.list(null, "")).items, []);
  assert.deepEqual(await readNote(noteId), {revision: 0, snapshot: "AAA="});
  keptDoc.getText("body").insert(0, "Preexisting shared text");
  assert.deepEqual(await putNote(keptId, Y.encodeStateAsUpdate(keptDoc)), {revision: 1});
  const keptBefore = await readNote(keptId);

  assert.equal((await run([])).at(-1).accepted, 4);
  assert.equal((await db.list(null, "")).items.length, 4);
  const archived = await db.get(noteId), file = await db.get(fileId);
  assert.equal(archived.data.title, "Étude & notes");
  assert.equal(file.data.title, "Standalone.pdf");
  assert.deepEqual([archived.data.type, file.data.type], ["document", "document"]);
  assert.deepEqual([archived.data.zotero.type, file.data.zotero.type], ["note", "attachment"]);
  assert.deepEqual([archived.data.tags, file.data.tags], [["Géologie"], ["Field work"]]);
  const {collections} = await (await request("collections")).json();
  const {id: collection} = collections.find(entry => entry.name === "Field sources");
  const filtered = await (await request("items?" + new URLSearchParams({collection, tag: "Field work", q: "Standalone"}))).json();
  assert.deepEqual(filtered.items.map(item => item.id), [fileId]);
  const [original] = archived.data.zotero.notes;
  assert.equal(original.id, noteId);
  assert.equal(original.text, "Étude & notes\nÀ vérifier.");
  assert.match(original.html, /<script>hidden\(\)<\/script>.*data-attachment-key="SOLOIMG1"/);
  const [pdf] = file.data.attachments, [image] = archived.data.attachments;
  assert.equal(pdf.note.text, "Legacy attachment note");
  assert.equal(pdf.annotations[0].id, annotationId);
  assert.equal(pdf.annotations[0].pageLabel, "3");
  assert.equal(pdf.annotations[0].external, true);
  assert.deepEqual(JSON.parse(pdf.annotations[0].position), {pageIndex: 0, rects: [[2, 3, 12, 16]]});
  assert.equal(image.mode, 4);
  await assert.rejects(db.get(imageId), {status: 404});
  const files = await Promise.all([pdf, image].map(async attachment => {
    const bytes = await readFile(join(dir, "storage", attachment.key, attachment.name));
    assert.equal(attachment.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(Buffer.from(await (await request("blobs/" + attachment.sha256)).arrayBuffer()), bytes);
    return {sha256: attachment.sha256, bytes};
  }));
  assert.deepEqual(await readNote(keptId), keptBefore);
  const importedNote = await readNote(noteId);
  assert.equal(importedNote.revision, 1);
  Y.applyUpdate(doc, Buffer.from(importedNote.snapshot, "base64"));
  const body = doc.getText("body");
  assert.equal(body.toString(), original.text);
  const beforeEdit = Y.encodeStateVector(doc);
  body.insert(body.length, "\nReviewed in Metis.");
  assert.deepEqual(await putNote(noteId, Y.encodeStateAsUpdate(doc, beforeEdit)), {revision: 2});
  const edited = await readNote(noteId);
  await rename(join(dir, "storage"), join(dir, "offline storage"));
  assert.equal((await run([])).at(-1).accepted, 4);
  assert.deepEqual(await db.get(noteId), archived);
  assert.deepEqual(await db.get(fileId), file);
  assert.deepEqual(await readNote(noteId), edited);

  if (process.env.RESTORE_DATABASE_URL) {
    const archive = join(dir, "portable"), destination = join(dir, "restored");
    await backup(connection, scope, managed, archive);
    await restore(process.env.RESTORE_DATABASE_URL, scope, destination, archive);
    const copy = await openLibrary(process.env.RESTORE_DATABASE_URL, scope);
    try {
      assert.deepEqual(await copy.get(noteId), archived);
      assert.deepEqual(await copy.get(fileId), file);
      assert.deepEqual(await copy.note(noteId), edited);
      assert.deepEqual(await copy.note(keptId), keptBefore);
      for (const {sha256, bytes} of files) {
        assert.deepEqual(await readFile(join(destination, scope, sha256)), bytes);
      }
    } finally { await copy.close(); }
  }
});

test("Zotero migration preserves specialist citations and links on records with typed titles", {timeout: 30000}, async t => {
  const [scope, token, profile] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-zotero-csl-"));
  const sqlite = join(root, "zotero.sqlite");
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), join(root, "managed"));
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = `${origin}/v1/libraries/${scope}`;
  const get = path => fetch(base + path, {headers: {authorization: "Bearer " + token}});
  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  await exec("python3", [importer("test_profile.py"), sqlite, "--bibliographic"]);
  const args = [importer("zotero.py"), sqlite, "--origin", profile, "--library", "1", "--destination", scope, "--api", origin];
  async function run(...options) {
    const {stdout} = await exec("python3", [...args, ...options], {env: {...process.env, METIS_TOKEN: token}});
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  const preview = await run("--dry-run");
  assert.deepEqual([preview.ready, preview.skipped, preview.failed], [6, 1, 0]);
  const imported = await run();
  assert.deepEqual([imported.accepted, imported.skipped, imported.failed, imported.sharedAnnotations], [6, 1, 0, 1]);

  const response = await get("/bibliography");
  assert.equal(response.status, 200);
  const {items} = await response.json();
  const records = new Map(items.map(record => [record.type, record]));
  assert.deepEqual([...records.keys()].sort(), ["legal_case", "motion_picture", "patent", "software", "speech", "webpage"]);
  const legal = records.get("legal_case");
  assert.deepEqual([legal.title, legal.authority, legal.number, legal["container-title"], legal.volume, legal.page, legal["title-short"], legal.issued],
    ["River Watch v. Land Office", "Regional Court", "42-R", "Regional Reports", "17", "21", "River Watch", {"date-parts": [[2004, 3, 9]]}]);
  const patent = records.get("patent");
  assert.deepEqual([patent.number, patent.authority, patent.author, patent.issued, patent.submitted, patent["original-date"], patent.note],
    ["GB123", "Patent Office", [{family: "Singh", given: "Nora"}], {"date-parts": [[2023]]}, {"date-parts": [[2021, 2]]},
      {literal: "Unknown date"}, undefined]);
  const software = records.get("software");
  assert.deepEqual([software.publisher, software.version, software.genre, software.medium, software.author, software.accessed],
    ["Signal Lab", "2.1", "R", "Linux", [{family: "Chen", given: "Rae"}, {literal: "Signal Group"}], {"date-parts": [[2024, 11, 7]]}]);
  const presentation = records.get("speech");
  assert.deepEqual([presentation["event-title"], presentation["event-place"], presentation.author, presentation.issued],
    ["Annual Coastal Conference", "Bristol", [{family: "Silva", given: "Ana"}], {"date-parts": [[2024, 2, 29]]}]);
  const web = records.get("webpage");
  assert.deepEqual([web["container-title"], web.genre, web.issued, web.accessed],
    ["Field station", "Data portal", {literal: "Spring 2024"}, {"date-parts": [[2024, 4, 6]]}]);
  const film = records.get("motion_picture");
  assert.deepEqual([film.director, film["script-writer"], film.genre, film.publisher],
    [[{family: "Mori", given: "Akira"}], [{family: "Voss", given: "Eva"}], "Documentary", "Studio"]);
  for (const [q, id] of [["Akira Mori", film.id], ["Eva Voss", film.id], ["42-R regional court", legal.id],
    ["coastal conference bristol", presentation.id], ["private import note", null]]) {
    const search = await get("/items?" + new URLSearchParams({mode: "metadata", q}));
    assert.equal(search.status, 200);
    assert.deepEqual((await search.json()).items.map(item => item.id), id ? [id] : [], q);
  }

  const {styleVersion, localeVersion} = await (await get("/citations/styles")).json();
  const post = (path, body) => fetch(base + path, {method: "POST", body: JSON.stringify(body),
    headers: {authorization: "Bearer " + token, "content-type": "application/json"}});
  const citation = await post("/citations/export", {version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
    clusters: [{id: "case", references: [{id: legal.id}]}]});
  assert.equal(citation.status, 200);
  const rendered = await post("/citations/render", await citation.json());
  assert.equal(rendered.status, 200);
  const [entry] = (await rendered.json()).bibliography;
  assert.match(entry, /River Watch v\. Land Office/);
  assert.match(entry, /17 Regional Reports 21/);
  assert.match(entry, /2004/);

  const legalSource = await library.get(legal.id);
  assert.equal(legalSource.data.zotero.fields.dateDecided, "2004-03-09 9 March 2004");
  assert.equal((await library.get(patent.id)).data.zotero.fields.extra, "Private import note");
  const [{sha256, annotations: [annotation]}] = legalSource.data.attachments.filter(file => file.sha256);
  for (const [url, expected] of [
    ["zotero://select/library/items/ITEM0123", {library: scope, reference: legal.id}],
    ["zotero://open-pdf/library/items/FILE0001?page=1&annotation=MARK0001",
      {library: scope, reference: legal.id, attachment: sha256, page: 1, annotation: annotation.id}]
  ]) {
    const linked = await get("/zotero-links?" + new URLSearchParams({url}));
    assert.equal(linked.status, 200);
    assert.deepEqual(await linked.json(), expected);
  }
  await library.patch(legal.id, randomUUID(), legalSource.revision, {title: "Locally edited case title"});
  const checkpoint = await library.changeCursor();
  assert.deepEqual(await run(), imported);
  assert.equal(await library.changeCursor(), checkpoint);
  assert.equal((await library.get(legal.id)).data.title, "Locally edited case title");
});

test("Zotero group links use the public group ID and cannot resolve to a personal-library copy", async t => {
  const [scope, token, sourceId] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-zotero-group-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), join(root, "files"));
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  const apiOrigin = "http://127.0.0.1:" + server.address().port;
  const exec = promisify(execFile);
  const importer = name => fileURLToPath(new URL("../importers/" + name, import.meta.url));
  const profile = join(root, "zotero.sqlite");
  await exec("python3", [importer("test_profile.py"), profile, "--group"]);
  const imported = await exec("python3", [importer("zotero.py"), profile, "--origin", sourceId, "--library", "7", "--destination", scope,
    "--api", apiOrigin], {env: {...process.env, METIS_TOKEN: token}});
  assert.equal(JSON.parse(imported.stdout.trim().split("\n").at(-1)).accepted, 1);
  const [groupItem] = (await library.list(null, "")).items;
  const {data} = await library.get(groupItem.id);
  assert.deepEqual([data.zotero.library, data.zotero.libraryType, data.zotero.groupId], [7, "group", "82571"]);
  const personalItem = randomUUID();
  await library.put(personalItem, randomUUID(), 0, {type: "book", title: "Private copy",
    zotero: {origin: randomUUID(), library: 1, key: data.zotero.key}});
  const {sha256: attachment, annotations: [mark]} = data.attachments.find(entry => entry.sha256);
  assert.deepEqual(await library.zoteroLink("zotero://select/library/items/ITEM0123"), {library: scope, reference: personalItem});
  assert.deepEqual(await library.zoteroLink("zotero://select/groups/82571/items/ITEM0123"), {library: scope, reference: groupItem.id});
  assert.deepEqual(await library.zoteroLink("zotero://open-pdf/groups/82571/items/FILE0001?annotation=MARK0001"),
    {library: scope, reference: groupItem.id, attachment, page: 1, annotation: mark.id});
  await assert.rejects(library.zoteroLink("zotero://select/groups/7/items/ITEM0123"), {status: 404});
  await assert.rejects(library.zoteroLink("zotero://open-pdf/groups/82571/items/FILE0001?annotation=MARK0001&annotation=MARK0002"), {status: 400});
  await assert.rejects(library.zoteroLink("https://example.org/library/items/ITEM0123"), {status: 400});

  const holder = randomUUID();
  const file = {sha256: attachment, name: "Moved PDF.pdf", contentType: "application/pdf"};
  await library.put(holder, randomUUID(), 0, {type: "book", title: "Reference holding the imported file", attachments: [file]});
  const {revision} = await library.get(groupItem.id);
  await library.patch(groupItem.id, randomUUID(), revision, {attachments: []});
  const pageLink = "zotero://open-pdf/groups/82571/items/FILE0001?page=1";
  const markLink = pageLink + "&annotation=MARK0001";
  const target = {library: scope, reference: groupItem.id, attachment, page: 1};
  assert.deepEqual(await library.zoteroLink(pageLink), target);
  assert.deepEqual(await library.zoteroLink(markLink), {...target, annotation: mark.id});
  assert.deepEqual(await library.resolveReferenceLink(groupItem.id, attachment, mark.id), {id: groupItem.id, matchedBy: "annotation",
    attachmentAvailable: true, annotation: {id: mark.id, page: 1}, attachmentItem: holder});
  await library.patch(holder, randomUUID(), 1, {zotero: {...data.zotero, origin: randomUUID()},
    attachments: [{...file, key: "FILE0001"}]});
  assert.deepEqual(await library.zoteroLink(pageLink), {...target, reference: holder});
  assert.deepEqual(await library.zoteroLink(markLink), {...target, annotation: mark.id});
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

test("a note batch commits valid offline edits without authorizing other queued edits", async t => {
  const [scope, note] = Array.from({length: 2}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  t.after(() => library.close());
  const issuer = "https://institution.example";
  await library.members.issue({name: "Institution editor", role: "editor", subject: "editor"}, issuer);
  const {token} = await library.members.openInstitution(issuer, "editor", Date.now() + 60_000);
  const sessionId = createHash("sha256").update(token).digest("hex");
  const institutional = await library.members.authenticateSession(sessionId, issuer);
  assert.ok(institutional);
  const [editor, reader, revoked] = await Promise.all(["editor", "reader", "editor"].map((role, index) =>
    library.members.issue({name: `Batch collaborator ${index}`, role})));
  await library.members.revoke(revoked.id);

  function update(text) {
    const document = new Y.Doc();
    document.getText("body").insert(0, text);
    const bytes = Buffer.from(Y.encodeStateAsUpdate(document));
    document.destroy();
    return bytes;
  }
  const alpha = update("alpha"), beta = update("beta"), denied = update("denied");
  const results = await library.mergeNoteBatch(note, [
    {actor: editor, update: Buffer.from([255])},
    {actor: reader, update: denied},
    {actor: revoked, update: denied},
    {actor: {...editor, sessionId}, update: denied},
    {actor: institutional, update: alpha},
    {actor: editor, update: beta},
    {actor: institutional, update: alpha}
  ]);
  assert.deepEqual(results.map(({error, revision}) => error ? [error.status] : revision), [[400], [403], [403], [403], 1, 2, 2]);
  const persisted = await library.note(note);
  assert.equal(persisted.revision, 2);
  const restored = new Y.Doc();
  t.after(() => restored.destroy());
  Y.applyUpdate(restored, Buffer.from(persisted.snapshot, "base64"));
  assert.match(restored.getText("body").toString(), /^(alphabeta|betaalpha)$/);

  await library.members.closeSession(sessionId);
  const [closed] = await library.mergeNoteBatch(note, [{actor: institutional, update: denied}]);
  assert.equal(closed.error?.status, 403);
  assert.deepEqual(await library.note(note), persisted);
});

test("member authentication batches fresh SQL reads and scopes every credential to its library", async t => {
  const [first, second] = Array.from({length: 2}, randomUUID);
  const connection = process.env.DATABASE_URL;
  const provisioned = await openLibrary(connection, first);
  await provisioned.close();
  const sql = database(connection);
  t.after(() => sql.destroy());
  await sql("metis_libraries").insert({id: second});
  const authenticateMember = memberAuthenticator(sql);
  const firstLibrary = libraryStore(sql, first, {authenticateMember});
  const secondLibrary = libraryStore(sql, second, {authenticateMember});
  const editor = await firstLibrary.members.issue({name: "First editor", role: "editor"});
  const reader = await secondLibrary.members.issue({name: "Second reader", role: "reader"});
  const expired = await firstLibrary.members.issue({name: "Former reader", role: "reader"});
  await sql("metis_members").where({library: first, id: expired.id}).update({expires_ms: Date.now() - 1});
  const editorActor = {id: editor.id, role: editor.role, name: editor.name};
  const readerActor = {id: reader.id, role: reader.role, name: reader.name};
  let queries = 0;
  sql.on("query", event => { if (/^select .*metis_members/.test(event.sql)) queries++; });
  assert.deepEqual(await Promise.all([
    firstLibrary.members.authenticate(editor.token), firstLibrary.members.authenticate(editor.token),
    secondLibrary.members.authenticate(reader.token), firstLibrary.members.authenticate(reader.token),
    secondLibrary.members.authenticate(editor.token), firstLibrary.members.authenticate(expired.token),
    firstLibrary.members.authenticate("malformed")
  ]), [editorActor, editorActor, readerActor, null, null, null, null]);
  assert.equal(queries, 1);

  queries = 0;
  const burst = [firstLibrary.members.authenticate(editor.token), ...Array.from({length: 128}, (_, index) =>
    firstLibrary.members.authenticate(index.toString(16).padStart(64, "0")))];
  assert.deepEqual(await Promise.all(burst), [editorActor, ...Array(128).fill(null)]);
  assert.equal(queries, 2);

  queries = 0;
  const started = once(sql, "query");
  const earlier = firstLibrary.members.authenticate(editor.token);
  await started;
  assert.deepEqual(await Promise.all([earlier, firstLibrary.members.authenticate(editor.token)]), [editorActor, editorActor]);
  assert.equal(queries, 2);
  await firstLibrary.members.revoke(editor.id);
  assert.equal(await firstLibrary.members.authenticate(editor.token), null);
});

test("note refresh reads changed snapshots, member access and the library fence in one SQL statement", async t => {
  const [scope, changed, unchanged, empty] = Array.from({length: 4}, randomUUID);
  const connection = process.env.DATABASE_URL;
  const provisioned = await openLibrary(connection, scope);
  await provisioned.close();
  const sql = database(connection);
  t.after(() => sql.destroy());
  const library = libraryStore(sql, scope);
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  const revoked = await library.members.issue({name: "Former reader", role: "reader"});
  await library.members.revoke(revoked.id);
  const issuer = "https://institution.example";
  await library.members.issue({name: "Institution reader", role: "reader", subject: "reader"}, issuer);
  const {token} = await library.members.openInstitution(issuer, "reader", Date.now() + 60_000);
  const session = createHash("sha256").update(token).digest("hex");
  const reader = await library.members.authenticateSession(session, issuer);
  const document = new Y.Doc();
  t.after(() => document.destroy());
  document.getText("body").insert(0, "Persisted text");
  const update = Buffer.from(Y.encodeStateAsUpdate(document));
  await library.mergeNote(changed, update, editor);
  await library.mergeNote(unchanged, update, editor);

  const known = new Map([[changed, 0], [unchanged, 1], [empty, undefined]]);
  const actors = [editor, revoked, reader, {...editor, sessionId: session}];
  const statements = [];
  sql.on("query", event => statements.push(event.sql));
  const feed = await library.noteFeed(known, actors);
  assert.equal(statements.length, 1);
  assert.equal(feed.writable, true);
  assert.deepEqual(feed.active, new Set([editor.id, session]));
  assert.deepEqual(feed.states, new Map([[changed, {revision: 1, snapshot: update.toString("base64")}],
    [empty, {revision: 0, snapshot: "AAA="}]]));

  await library.members.closeSession(session);
  await sql("metis_libraries").where({id: scope}).update({write_fence: randomUUID()});
  statements.length = 0;
  const fenced = await library.noteFeed(new Map([[changed, 1], [unchanged, 1], [empty, 0]]), actors);
  assert.equal(statements.length, 1);
  assert.equal(fenced.writable, false);
  assert.deepEqual(fenced.active, new Set([editor.id]));
  assert.equal(fenced.states.size, 0);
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

test("note subscribers get small deltas, preserve delete sets and receive a complete checkpoint on reconnect", {timeout: 15000}, async t => {
  const [scope, note, token] = Array.from({length: 3}, randomUUID);
  const connection = process.env.DATABASE_URL;
  const source = await openLibrary(connection, scope), replica = await openLibrary(connection, scope);
  const servers = [], clients = [];
  const writer = new Y.Doc(), reader = new Y.Doc();
  t.after(async () => {
    for (const client of clients) client.terminate();
    await Promise.all(servers.map(server => server.shutdown()));
    await Promise.all([source.close(), replica.close()]);
    writer.destroy();
    reader.destroy();
  });
  async function listen(library) {
    const server = api(library, scope, token, undefined, null, null);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "ws://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/notes/" + note;
  }
  async function connect(address, credential, options = {}) {
    const socket = new WebSocket(address);
    const messages = on(socket, "message", {signal: AbortSignal.timeout(9000)});
    clients.push(socket);
    await once(socket, "open");
    socket.send(JSON.stringify({type: "auth", token: credential, ...options}));
    return {socket, async next() { return JSON.parse((await messages.next()).value[0].toString()); }};
  }
  const body = writer.getText("body"), received = reader.getText("body");
  body.insert(0, "Existing field notes about the site.\n".repeat(3500));
  await source.mergeNote(note, Buffer.from(Y.encodeStateAsUpdate(writer)));
  const [primary, secondary] = await Promise.all([listen(source), listen(replica)]);
  const member = await source.members.issue({name: "Field reader", role: "reader"});
  const incremental = await connect(secondary, member.token, {deltas: true});
  const legacy = await connect(primary, token);
  const first = await incremental.next();
  assert.equal(first.type, "snapshot");
  assert.equal(first.revision, 1);
  assert.deepEqual(await legacy.next(), first);
  Y.applyUpdate(reader, Buffer.from(first.snapshot, "base64"));
  assert.equal(received.toString(), body.toString());

  let previousRevision = first.revision;
  async function acceptDelta(revision) {
    const frame = await incremental.next();
    assert.equal(frame.type, "delta");
    assert.equal(frame.baseRevision, previousRevision);
    assert.equal(frame.revision, revision);
    assert.ok(frame.update.length < 500);
    Y.applyUpdate(reader, Buffer.from(frame.update, "base64"));
    assert.deepEqual(await legacy.next(), {type: "snapshot", ...await source.note(note)});
    previousRevision = revision;
  }
  function edit(callback) {
    const vector = Y.encodeStateVector(writer);
    callback();
    return Buffer.from(Y.encodeStateAsUpdate(writer, vector));
  }
  const suffix = edit(() => body.insert(body.length, "Latest measurement.\n"));
  await acceptDelta(await source.mergeNote(note, suffix));
  assert.equal(received.toString(), body.toString());

  const deletion = edit(() => body.delete(0, 9));
  await acceptDelta(await source.mergeNote(note, deletion));
  assert.equal(received.toString(), body.toString());

  const earlier = edit(() => body.insert(body.length, "Earlier offline edit.\n"));
  const later = edit(() => body.insert(body.length, "Later offline edit.\n"));
  await acceptDelta(await source.mergeNote(note, later));
  assert.ok(received.toString().endsWith("Latest measurement.\n"));
  await acceptDelta(await source.mergeNote(note, earlier));
  assert.equal(received.toString(), body.toString());

  incremental.socket.terminate();
  const fresh = await connect(primary, member.token, {deltas: true});
  assert.deepEqual(await fresh.next(), {type: "snapshot", ...await source.note(note)});
});
