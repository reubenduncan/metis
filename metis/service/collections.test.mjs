import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {api} from "./server.mjs";
import {openLibrary} from "./library.mjs";

test("nested library organization is revisioned, permission scoped and searchable", async t => {
  const scope = randomUUID(), id = randomUUID(), token = randomUUID(), parent = randomUUID(), child = randomUUID();
  const lib = await openLibrary(process.env.DATABASE_URL, scope);
  const other = await openLibrary(process.env.DATABASE_URL, randomUUID());
  const viewer = await lib.members.issue({name: "Read-only team member", role: "reader"});
  const server = api(lib, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await lib.close(); await other.close(); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  function request(path, {method = "GET", body, credential = token, key = randomUUID()} = {}) {
    return fetch(base + path, {method, body: JSON.stringify(body),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": key}});
  }
  const collection = value => "/collections/" + value;
  const update = (path, body, options) => request(path, {method: "PUT", body, ...options});
  const rootKey = randomUUID();
  const create = {baseRevision: 0, name: "Shared library"};
  assert.equal((await update(collection(parent), create, {credential: viewer.token})).status, 403);
  const root = await (await update(collection(parent), create, {key: rootKey})).json();
  assert.equal(root.revision, 1);
  assert.deepEqual(await (await update(collection(parent), create, {key: rootKey})).json(), root);
  assert.equal((await update(collection(child), {baseRevision: 0, name: "Papers", parent})).status, 200);
  assert.equal((await update(collection(parent), {baseRevision: 1, name: "Cycle", parent: child})).status, 409);
  assert.equal((await request(collection(parent), {method: "DELETE", body: {baseRevision: 1}})).status, 409);

  const change = (collectionId, present) => request(collection(collectionId) + "/items/" + id, {method: present ? "PUT" : "DELETE"});
  assert.equal((await change(child, true)).status, 404);
  await lib.put(id, randomUUID(), 0, {type: "book", title: "Report", tags: ["Géologie", "géologie", "Field methods"]});
  assert.equal((await change(child, true)).status, 200);
  assert.equal((await change(child, true)).status, 200);
  const search = "/items?" + new URLSearchParams({collection: child, tag: "GÉOLOGIE", q: "Report"});
  const response = await request(search, {credential: viewer.token});
  assert.deepEqual((await response.json()).items.map(item => item.id), [id]);
  assert.deepEqual((await (await request("/items/" + id + "/collections")).json()).collections, [child]);
  assert.deepEqual(new Set((await (await request("/tags")).json()).tags), new Set(["Géologie", "Field methods"]));
  assert.equal((await other.list(null, "", {collection: child, tag: "Géologie"})).items.length, 0);
  assert.equal((await request(collection(child), {method: "DELETE", body: {baseRevision: 1}})).status, 409);
  assert.equal((await change(child, false)).status, 200);
  assert.equal((await change(child, false)).status, 200);
  assert.equal((await (await request(search)).json()).items.length, 0);
  assert.equal((await update(collection(child), {baseRevision: 1, name: "Moved papers", parent: null})).status, 200);
  assert.equal((await request(collection(child), {method: "DELETE", body: {baseRevision: 1}})).status, 409);
  assert.equal((await request(collection(child), {method: "DELETE", body: {baseRevision: 2}})).status, 200);
  assert.equal((await update(collection(child), create)).status, 409);

  const patch = await request("/items/" + id, {method: "PATCH", body: {baseRevision: 1, fields: {tags: []}}});
  assert.equal(patch.status, 200);
  assert.deepEqual((await (await request("/tags")).json()).tags, []);
  assert.equal((await request("/items/" + id + "/collections", {method: "PUT", body: {baseRevision: 2, data: {title: "Bad", type: "book"}}})).status, 404);
});
