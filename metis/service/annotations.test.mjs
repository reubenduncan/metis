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
