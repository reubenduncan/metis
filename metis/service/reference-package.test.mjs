import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buffer} from "node:stream/consumers";
import test from "node:test";
import yauzl from "yauzl";
import yazl from "yazl";
import {catalog} from "../citations/render.mjs";
import {decodeTransfer, encodeTransfer} from "../citations/manifest.mjs";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function entries(bytes) {
  const archive = await yauzl.fromBufferPromise(bytes);
  const entries = new Map();
  for await (const entry of archive.eachEntry()) entries.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
  return entries;
}

function zip(entries) {
  const archive = new yazl.ZipFile();
  for (const [name, contents] of entries) archive.addBuffer(contents, name);
  archive.end();
  return buffer(archive.outputStream);
}

test("portable packages carry verified files and keep citation links and metadata in populated libraries", {timeout: 30000}, async t => {
  const [sourceId, targetId, otherId, id, token] = Array.from({length: 5}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-package-"));
  const scopes = [sourceId, targetId, otherId];
  const [source, target, other] = await Promise.all(scopes.map((scope, index) => openLibrary(index
    ? process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL : process.env.DATABASE_URL, scope)));
  const libraries = new Map([source, target, other].map((library, index) => [scopes[index], libraryContext(library, scopes[index], tokenDigest(token), root)]));
  const server = apiServer(scope => libraries.get(scope), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await Promise.all([source.close(), target.close(), other.close()]);
    await rm(root, {recursive: true, force: true});
  });
  const request = (scope, path, {method = "GET", body, key = randomUUID(), credential = token, media} = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${scope}${path}`, {method, body,
      headers: {authorization: "Bearer " + credential, "idempotency-key": key, ...(media && {"content-type": media})}});
  const paper = "/items/" + id;
  const original = {id, type: "book", title: "Research atlas", author: [{family: "Ali", given: "Sam"}]};
  await source.put(id, randomUUID(), 0, {...original, zotero: {notes: [{text: "Internal note"}], key: "PRIVATE1"}});
  await target.put(id, randomUUID(), 0, {...original, title: "Team's edited atlas"});
  await other.put(randomUUID(), randomUUID(), 0, {type: "book", title: "Existing unrelated reference"});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const version = Buffer.concat([pdf, Buffer.from("\n% Second edition\n")]);
  for (const [scope, content] of [[sourceId, pdf], [sourceId, version], [targetId, pdf]]) {
    assert.equal((await request(scope, paper + "/pdf/" + sha(content), {method: "PUT", body: content, media: "application/pdf"})).status, 201);
  }
  const stored = await source.get(id);
  const [first, second] = stored.data.attachments;
  await source.patch(id, randomUUID(), stored.revision, {attachments: [first, {...second, name: "C:\\Users\\Private\\edited.pdf"}]});
  const reader = await source.members.issue({name: "Export reader", role: "reader"});
  const restricted = await target.members.issue({name: "Import reader", role: "reader"});
  const response = await request(sourceId, paper + "/package", {credential: reader.token});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  const exported = Buffer.from(await response.arrayBuffer());
  const files = await entries(exported);
  assert.deepEqual([...files.keys()], ["reference.json", "files/" + sha(pdf), "files/" + sha(version)]);
  const manifest = JSON.parse(files.get("reference.json"));
  assert.deepEqual(manifest.reference, original);
  assert.equal(manifest.files[1].name, "edited.pdf");
  assert.deepEqual(files.get("files/" + sha(pdf)), pdf);
  const send = (scope, body, options) => request(scope, "/reference-packages", {method: "POST", body, media: "application/zip", ...options});
  assert.equal((await send(targetId, exported, {credential: restricted.token})).status, 403);
  const corrupted = new Map(files).set("files/" + sha(version), Buffer.alloc(version.length));
  assert.equal((await send(otherId, await zip(corrupted))).status, 422);
  assert.equal((await request(otherId, "/blobs/" + sha(pdf))).status, 404);
  assert.equal((await request(otherId, paper)).status, 404);

  const key = randomUUID();
  const merged = await send(targetId, exported, {key});
  assert.equal(merged.status, 200);
  const receipt = await merged.json();
  assert.deepEqual({id: receipt.id, status: receipt.status, addedFiles: receipt.addedFiles}, {id, status: "present", addedFiles: 1});
  assert.deepEqual(await (await send(targetId, exported, {key})).json(), receipt);
  assert.equal((await send(targetId, await zip(corrupted), {key})).status, 409);
  assert.equal((await (await send(targetId, exported)).json()).addedFiles, 0);
  assert.equal((await target.get(id)).data.title, "Team's edited atlas");
  assert.deepEqual(Buffer.from(await (await request(targetId, "/blobs/" + sha(version))).arrayBuffer()), version);
  assert.equal((await send(otherId, exported)).status, 201);
  assert.equal((await other.get(id)).data.attachments.length, 2);
  assert.equal((await other.get(id)).data.zotero, undefined);

  const {styleVersion, localeVersion} = catalog();
  const marker = encodeTransfer({version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion,
    items: [original], clusters: [{id: "portable", references: [{id, locator: "12"}]}]});
  const relink = await request(targetId, "/citations/relink", {method: "POST", media: "application/json", body: JSON.stringify({markers: [marker]})});
  const result = await relink.json();
  assert.equal(relink.status, 200);
  assert.equal(result.sources[0].matchedBy, "id");
  assert.equal(result.sources[0].itemId, id);
  const updatedMarker = decodeTransfer(result.occurrences[0].marker);
  assert.equal(updatedMarker.items[0].title, "Team's edited atlas");
  assert.equal(updatedMarker.clusters[0].references[0].locator, "12");
});
