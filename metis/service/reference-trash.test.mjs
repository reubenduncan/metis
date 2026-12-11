import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import * as Y from "yjs";
import {backup, restore} from "./backup.mjs";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("Trash preserves reference identity and assets across revisions and restores", async t => {
  const connection = process.env.DATABASE_URL;
  const scope = randomUUID(), id = randomUUID(), token = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "metis-trash-"));
  const files = join(directory, "blobs");
  const library = await openLibrary(connection, scope);
  const context = libraryContext(library, scope, tokenDigest(token), files);
  const server = apiServer(key => key === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(directory, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const send = (path, method = "GET", body, key = randomUUID(), credential = token) => fetch(origin + path, {
    method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: {authorization: "Bearer " + credential, "idempotency-key": key,
      "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"}
  });
  const path = "/items/" + id, DOI = "10.5100/trash.book";
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await send("/blobs/" + sha256, "PUT", bytes)).status, 200);
  const data = {type: "book", title: "Field station", DOI, ISBN: "9780306406157", author: [{family: "García"}],
    attachments: [{sha256, name: "Field station.pdf", contentType: "application/pdf"}]};
  await library.put(id, randomUUID(), 0, data);
  const job = await library.jobs.claim({localOnly: true});
  await library.jobs.finish(job, {sources: [{itemId: id, sha256, pages: [{page: 1, text: "sheltered water",
    method: "pdf-text", truncated: false}]}]});
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  doc.getText("body").insert(0, "Shared research note");
  await library.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(doc)));
  const note = await library.note(id);
  const collection = randomUUID(), annotation = randomUUID();
  await library.collections.put(collection, randomUUID(), {baseRevision: 0, name: "Fieldwork"});
  await library.collections.membership(collection, id, randomUUID(), true);
  const mark = {baseRevision: 0, attachment: sha256, page: 1, kind: "page-note", comment: "At the station"};
  await library.annotations.write(id, annotation, randomUUID(), mark);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  const before = await library.changeCursor();
  const change = {baseRevision: 1, trashed: true}, key = randomUUID();
  assert.equal((await send(path + "/trash", "PUT", change, key, reader.token)).status, 403);
  const request = await send(path + "/trash", "PUT", change, key, editor.token);
  assert.equal(request.status, 200);
  const receipt = await request.json();
  assert.deepEqual(receipt, {id, trashed: true, revision: 2, cursor: (BigInt(before) + 1n).toString()});
  assert.deepEqual(await (await send(path + "/trash", "PUT", change, key, editor.token)).json(), receipt);
  assert.deepEqual((await (await send("/changes?after=" + before)).json()).changes, [receipt]);
  assert.equal((await send(path + "/trash", "PUT", {...change, trashed: false})).status, 409);
  assert.equal((await send(path, "PATCH", {baseRevision: 2, fields: {title: "Overwritten"}})).status, 409);
  assert.equal((await send("/capture", "POST", {type: "book", title: "Duplicate capture", DOI})).status, 409);
  assert.equal((await send(path + "/annotations/" + randomUUID(), "PUT", mark)).status, 409);
  const list = async query => (await (await send("/items?" + new URLSearchParams(query), "GET", undefined, key, reader.token)).json()).items;
  assert.deepEqual(await list({q: "Field"}), []);
  assert.deepEqual(await list({mode: "metadata", q: "garcia"}), []);
  assert.deepEqual((await list({view: "trash", mode: "metadata", q: "garcia"})).map(item => item.id), [id]);
  assert.deepEqual((await library.searchPdfs("sheltered")).hits, []);
  assert.equal((await library.get(id)).trashed, true);
  assert.deepEqual(await library.note(id), note);
  const fallback = randomUUID();
  const candidates = new Map([[id, [data]], [fallback, [{...data, id: fallback}]]]);
  const relinked = await library.citationLinks(candidates);
  assert.equal(relinked.get(id).matchedBy, "id");
  assert.deepEqual(relinked.get(fallback), {status: "embedded"});
  const {styleVersion, localeVersion} = await (await send("/citations/styles")).json();
  const citation = await send("/citations/export", "POST", {version: 1, style: "apa", styleVersion,
    locale: "en-US", localeVersion, clusters: [{id: "station", references: [{id}]}]});
  assert.equal(citation.status, 200);
  const rendered = await send("/citations/render", "POST", await citation.json());
  assert.match((await rendered.json()).bibliography[0], /Field station/);

  if (process.env.RESTORE_DATABASE_URL) {
    const archive = join(directory, "archive"), storage = join(directory, "restored");
    const manifest = await backup(connection, scope, files, archive);
    assert.equal(manifest.version, 11);
    await restore(process.env.RESTORE_DATABASE_URL, scope, storage, archive);
    const copy = await openLibrary(process.env.RESTORE_DATABASE_URL, scope);
    try {
      assert.deepEqual(await copy.get(id), await library.get(id));
      assert.deepEqual(await copy.note(id), note);
      assert.deepEqual(await readFile(join(storage, scope, sha256)), bytes);
      await copy.setTrash(id, randomUUID(), {baseRevision: 2, trashed: false});
      assert.deepEqual((await copy.searchPdfs("sheltered")).hits.map(hit => hit.itemId), [id]);
    } finally { await copy.close(); }
  }
  const returned = await send(path + "/trash", "PUT", {baseRevision: 2, trashed: false});
  assert.equal(returned.status, 200);
  assert.equal((await returned.json()).revision, 3);
  assert.deepEqual(await library.get(id), {id, revision: 3, data: {...data, id}});
  assert.deepEqual((await list({collection})).map(item => item.id), [id]);
  assert.equal((await library.annotations.list(id, {attachment: sha256})).annotations[0].id, annotation);
  assert.deepEqual((await library.searchPdfs("sheltered")).hits.map(hit => hit.itemId), [id]);
  assert.equal((await library.citationLinks(candidates)).get(fallback).item.id, id);
});
