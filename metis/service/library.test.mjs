import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp, rm} from "node:fs/promises";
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
  let library;
  let server;
  let origin;
  async function start() {
    library = await openLibrary(connection, scope);
    server = api(library, scope, token);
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
  assert.deepEqual(preview.at(-1), {accepted: 0, ready: 1, skipped: 1, failed: 0});
  assert.equal(preview[0].key, "FILE0001");
  for (let i = 0; i < 2; i++) assert.equal((await run([])).at(-1).accepted, 1);
  const importedChanges = (await (await request("changes?after=2")).json()).changes;
  assert.equal(importedChanges.length, 1);
  const record = (await (await request("items/" + importedChanges[0].id)).json()).data;
  assert.equal(record.title, "Études");
  assert.equal(record.zotero.key, "ITEM0123");
  assert.deepEqual(record.author, [{literal: "Équipe"}, {family: "Li", given: "Ada"}]);
});
