import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {api} from "./server.mjs";
import {openLibrary} from "./library.mjs";

test("stale patches merge independent fields and describe concurrent edits to the same field", async t => {
  const scope = randomUUID(), id = randomUUID(), token = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(library, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const url = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/items/" + id;
  async function send(method, body, key = randomUUID()) {
    return fetch(url, {method, body: JSON.stringify(body),
      headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": key}});
  }
  assert.equal((await send("PUT", {baseRevision: 0, data: {type: "book", title: "Shared", edition: "First"}})).status, 200);
  const first = {baseRevision: 1, fields: {title: "Reviewed"}};
  const second = {baseRevision: 1, fields: {edition: "Second"}};
  const key = randomUUID();
  const [a, b] = await Promise.all([send("PATCH", first), send("PATCH", second, key)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await (await send("PATCH", second, key)).json(), await b.json());
  const conflict = await send("PATCH", {baseRevision: 1, fields: {title: "Draft", publisher: "Press"}});
  assert.equal(conflict.status, 409);
  assert.deepEqual((await conflict.json()).details, {revision: 3, fields: [{field: "title", remote: "Reviewed", proposed: "Draft"}]});
  assert.deepEqual((await (await send("GET")).json()).data, {id, type: "book", title: "Reviewed", edition: "Second"});
  assert.equal((await send("PATCH", {baseRevision: 3, fields: {title: "Draft", publisher: "Press"}})).status, 200);
  assert.equal((await send("PATCH", {baseRevision: 1, fields: {title: "Draft"}})).status, 200);
  assert.equal((await send("PATCH", {baseRevision: 4, fields: {id}})).status, 400);

  const beforeRemoval = await (await send("GET")).json();
  const stale = {baseRevision: 1, fields: {}, removeFields: ["edition"]};
  const conflictedRemoval = await send("PATCH", stale);
  assert.equal(conflictedRemoval.status, 409);
  assert.deepEqual((await conflictedRemoval.json()).details, {
    revision: beforeRemoval.revision,
    fields: [{field: "edition", remote: "Second", proposed: null, remove: true}]
  });
  for (const removeFields of ["edition", [], ["title"], ["type"], ["id"], ["edition", "edition"]]) {
    assert.equal((await send("PATCH", {baseRevision: beforeRemoval.revision, fields: {}, removeFields})).status, 400);
  }
  assert.equal((await send("PATCH", {baseRevision: beforeRemoval.revision, fields: {edition: null}, removeFields: ["edition"]})).status, 400);
  const removal = {baseRevision: beforeRemoval.revision, fields: {}, removeFields: ["publisher", "edition"]};
  const removalKey = randomUUID();
  const removed = await send("PATCH", removal, removalKey);
  assert.equal(removed.status, 200);
  const retried = await send("PATCH", {...removal, removeFields: ["edition", "publisher"]}, removalKey);
  assert.deepEqual(await retried.json(), await removed.json());
  assert.equal((await send("PATCH", {...removal, removeFields: ["edition"]}, removalKey)).status, 409);
  assert.deepEqual((await (await send("GET")).json()).data, {id, type: "book", title: "Draft"});
  const resurrected = await send("PATCH", {baseRevision: beforeRemoval.revision, fields: {edition: "Second"}});
  assert.equal(resurrected.status, 409);
  assert.deepEqual((await resurrected.json()).details.fields, [{field: "edition", remote: null, proposed: "Second"}]);
});
