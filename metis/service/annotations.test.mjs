import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {api} from "./server.mjs";
import {openLibrary} from "./library.mjs";

test("an authenticated PDF supports partial reads and revisioned annotations anchored to its digest", async t => {
  const scope = randomUUID(), token = randomUUID(), item = randomUUID(), mark = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const viewer = await library.members.issue({name: "Reader", role: "reader"});
  const files = await mkdtemp(join(tmpdir(), "metis-reader-"));
  const server = api(library, scope, token, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(files, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const request = (path, {method = "GET", auth = token, headers, body, key = randomUUID()} = {}) => fetch(origin + path, {
    method, headers: {authorization: "Bearer " + auth, "content-type": "application/json", "idempotency-key": key, ...headers},
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body)
  });
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = createHash("sha256").update(pdf).digest("hex");
  const blob = "/blobs/" + digest;
  assert.equal((await request(blob, {method: "PUT", body: pdf})).status, 200);
  assert.equal((await request(blob, {headers: {range: "bytes=0-4"}, auth: "invalid"})).status, 401);
  const header = await request(blob, {method: "HEAD"});
  assert.equal(header.status, 200);
  assert.equal(header.headers.get("content-length"), String(pdf.length));
  assert.equal(header.headers.get("accept-ranges"), "bytes");
  const start = await request(blob, {headers: {range: "bytes=0-4"}, auth: viewer.token});
  assert.equal(start.status, 206);
  assert.equal(start.headers.get("content-range"), "bytes 0-4/" + pdf.length);
  assert.equal(await start.text(), "%PDF-");
  const end = await request(blob, {headers: {range: "bytes=-4", "if-range": header.headers.get("etag")}});
  assert.equal(end.status, 206);
  assert.deepEqual(Buffer.from(await end.arrayBuffer()), pdf.subarray(-4));
  const stale = await request(blob, {headers: {range: "bytes=0-4", "if-range": '"stale"'}});
  assert.equal(stale.status, 200);
  assert.deepEqual(Buffer.from(await stale.arrayBuffer()), pdf);
  const missing = await request(blob, {headers: {range: "bytes=" + pdf.length + "-"}});
  assert.equal(missing.status, 416);
  assert.equal(missing.headers.get("content-range"), "bytes */" + pdf.length);

  await library.put(item, randomUUID(), 0, {type: "report", title: "Reader test", attachments: [{sha256: digest}]});
  const collection = "/items/" + item + "/annotations", write = collection + "/" + mark;
  const anchor = {attachment: digest, page: 1, kind: "highlight", quote: "Zotero",
    rects: [[60, 650, 130, 662]], comment: "First margin note"};
  assert.equal((await request(write, {method: "PUT", auth: viewer.token, body: {...anchor, baseRevision: 0}})).status, 403);
  assert.equal((await request(write, {method: "PUT", body: {...anchor, page: 0, baseRevision: 0}})).status, 400);
  assert.equal((await request(write, {method: "PUT", body: {...anchor, rects: [[1, 2, 1, 4]], baseRevision: 0}})).status, 400);
  const idempotency = randomUUID();
  const first = await (await request(write, {method: "PUT", body: {...anchor, baseRevision: 0}, key: idempotency})).json();
  assert.equal(first.revision, 1);
  assert.deepEqual(await (await request(write, {method: "PUT", body: {...anchor, baseRevision: 0}, key: idempotency})).json(), first);
  const page = collection + "?" + new URLSearchParams({attachment: digest, page: 1});
  const list = () => request(page, {auth: viewer.token}).then(response => response.json());
  assert.deepEqual((await list()).annotations, [{id: mark, item, revision: 1, ...anchor}]);

  const changed = {...anchor, comment: "Updated margin note", baseRevision: 1};
  assert.equal((await request(write, {method: "PUT", body: changed})).status, 200);
  const conflict = await request(write, {method: "PUT", body: {...changed, comment: "Parallel edit"}});
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).details.current.comment, "Updated margin note");
  assert.equal((await request(write, {method: "PUT", body: {...changed, baseRevision: 2, page: 2}})).status, 409);
  await library.patch(item, randomUUID(), 1, {attachments: []});
  assert.equal((await list()).annotations[0].attachment, digest);
  assert.equal((await request(collection + "/" + randomUUID(), {method: "PUT", body: {...anchor, baseRevision: 0}})).status, 404);
  assert.equal((await request(write, {method: "DELETE", body: {baseRevision: 2}})).status, 200);
  assert.deepEqual((await list()).annotations, []);
});

test("archived Zotero highlights and notes become shared annotations once per source ID", async t => {
  const [scope, token, item, highlight, note, unsupported, invalid, wrongFile] = Array.from({length: 8}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const viewer = await library.members.issue({name: "Reader", role: "reader"});
  const root = await mkdtemp(join(tmpdir(), "metis-zotero-annotations-"));
  const server = api(library, scope, token, root, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const send = (path, method = "GET", body, credential = token, key = randomUUID()) => fetch(origin + path, {method,
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: {authorization: "Bearer " + credential, "idempotency-key": key, "content-type": "application/json"}});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const fake = Buffer.from("This was named a PDF in the source database");
  const [digest, fakeDigest] = [pdf, fake].map(bytes => createHash("sha256").update(bytes).digest("hex"));
  for (const [hash, bytes] of [[digest, pdf], [fakeDigest, fake]]) assert.equal((await send("/blobs/" + hash, "PUT", bytes)).status, 200);
  const position = '{"pageIndex":0,"rects":[[1,2,10,15]]}';
  const data = {type: "book", title: "Migrated paper", zotero: {origin: randomUUID()}, attachments: [
    {name: "Paper.pdf", sha256: digest, annotations: [
      {id: highlight, type: 1, text: "Original quote", comment: "Original comment", position},
      {id: note, type: 2, comment: "An editor note", position: '{"pageIndex":1}'},
      {id: unsupported, type: 4, position}, {id: invalid, type: 1, text: "Broken geometry", position: "{malformed"}
    ]}, {name: "Fake.pdf", sha256: fakeDigest, annotations: [{id: wrongFile, type: 2, comment: "False PDF", position}]}
  ]};
  await library.put(item, randomUUID(), 0, data);
  const path = "/items/" + item + "/annotations";
  const importPath = path + "/zotero";
  assert.equal((await send(importPath, "POST", undefined, viewer.token)).status, 403);
  await assert.rejects(library.annotations.importZotero(item, randomUUID(), undefined, async hash => {
    if (hash === digest) await library.patch(item, randomUUID(), 1, {title: "Edited during import"});
    return hash === digest;
  }), {status: 409});
  assert.deepEqual((await library.annotations.list(item, {attachment: digest})).annotations, []);
  const key = randomUUID();
  const receipt = await (await send(importPath, "POST", undefined, token, key)).json();
  assert.deepEqual([receipt.kind, receipt.revision, receipt.addedAnnotations, receipt.existingAnnotations, receipt.skippedAnnotations],
    ["zotero-annotations", 2, 2, 0, 3]);
  assert.deepEqual(await (await send(importPath, "POST", undefined, token, key)).json(), receipt);
  assert.equal(await library.changeCursor(), receipt.cursor);
  assert.equal((await (await send(path + "?attachment=" + fakeDigest)).json()).annotations.length, 0);
  assert.equal((await send(path + "/" + highlight, "PUT", {kind: "highlight", attachment: digest, page: 1, rects: [[1, 2, 10, 15]],
    quote: "Original quote", comment: "Changed in Metis", baseRevision: 1})).status, 200);
  assert.equal((await send(path + "/" + note, "DELETE", {baseRevision: 1})).status, 200);
  const repeated = await (await send(importPath, "POST")).json();
  assert.deepEqual([repeated.addedAnnotations, repeated.existingAnnotations, repeated.skippedAnnotations], [0, 2, 3]);
  const {annotations} = await (await send(path + "?attachment=" + digest, "GET", undefined, viewer.token)).json();
  assert.deepEqual(annotations.map(({id, comment}) => ({id, comment})), [{id: highlight, comment: "Changed in Metis"}]);
  assert.deepEqual((await library.get(item)).data.attachments, data.attachments);
});
