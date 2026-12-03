import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {decodeTransfer, encodeTransfer} from "../citations/manifest.mjs";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("a transferred citation document relinks to the receiving library and retains unresolved citations", async t => {
  const sourceId = randomUUID(), targetId = randomUUID(), token = randomUUID();
  const source = await openLibrary(process.env.DATABASE_URL, sourceId);
  const target = await openLibrary(process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL, targetId);
  const libraries = new Map([[sourceId, source], [targetId, target]].map(([id, library]) =>
    [id, libraryContext(library, id, tokenDigest(token), "/unused")]));
  const server = apiServer(id => libraries.get(id), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await Promise.all([source.close(), target.close()]); });
  const request = (id, path, body, credential = token) => fetch(
    "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + id + "/citations/" + path, {
      method: body ? "POST" : "GET", headers: {authorization: "Bearer " + credential, "content-type": "application/json"},
      body: body && JSON.stringify(body)
    });
  const {styleVersion, localeVersion} = await (await request(sourceId, "styles")).json();
  const settings = {version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion};

  const persistedId = randomUUID(), oldDoi = randomUUID(), oldUrl = randomUUID();
  const missingId = randomUUID(), duplicateId = randomUUID(), sharedUrlId = randomUUID(), changedDoi = randomUUID();
  const newDoi = randomUUID(), newUrl = randomUUID();
  const duplicate = "10.5100/duplicate";
  const scopedURL = "https://catalog.example/reference";
  const sharedURL = "https://publisher.example/series";
  const conflictingURL = "https://publisher.example/reused-link";
  const put = (library, id, title, fields = {}) =>
    library.put(id, randomUUID(), 0, {type: "book", title, ...fields});

  await Promise.all([
    put(source, persistedId, "Original title"),
    put(source, oldDoi, "Original study", {DOI: "https://doi.org/10.5100/Study"}),
    put(source, oldUrl, "Original online book", {URL: scopedURL + "#original"}),
    put(source, missingId, "A source outside the receiving library"),
    put(source, duplicateId, "A source with duplicate catalog records", {DOI: duplicate}),
    put(source, sharedUrlId, "A book on a shared series page", {URL: sharedURL}),
    put(source, changedDoi, "An earlier edition", {DOI: "10.5100/earlier", URL: conflictingURL}),
    put(target, persistedId, "Receiving library title"),
    put(target, newDoi, "Receiving library study", {DOI: "doi:10.5100/study",
      note: "Private destination note", attachments: [{name: "private.pdf"}]}),
    put(target, newUrl, "Receiving library online book", {URL: scopedURL + "#local"}),
    put(target, randomUUID(), "First duplicate", {DOI: duplicate}),
    put(target, randomUUID(), "Second duplicate", {DOI: duplicate}),
    put(target, randomUUID(), "A chapter on the series page", {type: "chapter", URL: sharedURL}),
    put(target, randomUUID(), "Another edition", {DOI: "10.5100/another", URL: conflictingURL})
  ]);
  const exportMarker = async (id, occurrence, fields = {}) => {
    const reply = await request(sourceId, "export", {...settings, clusters: [{
      id: occurrence, references: [{id, ...fields}]
    }]});
    assert.equal(reply.status, 200);
    return (await reply.json()).marker;
  };
  const before = await exportMarker(persistedId, "first");
  await source.patch(persistedId, randomUUID(), 1, {title: "An edited source title"});
  const legacyId = "legacy-record";
  const legacy = encodeTransfer({...settings, items: [{id: legacyId, type: "book", title: "Another copy", DOI: "10.5100/STUDY"}],
    clusters: [{id: "legacy", references: [{id: legacyId}]}]});
  const markers = [before, await exportMarker(persistedId, "updated"),
    await exportMarker(oldDoi, "doi", {locator: "12", label: "page", prefix: "see", "suppress-author": true}),
    await exportMarker(oldUrl, "url"), await exportMarker(missingId, "missing"),
    await exportMarker(duplicateId, "duplicate"), await exportMarker(sharedUrlId, "shared"),
    await exportMarker(changedDoi, "edition"), legacy, before];
  const cursor = await target.changeCursor();
  const reader = await target.members.issue({name: "Document reader", role: "reader"});
  const capture = await target.members.issue({name: "Browser", role: "capture"});
  assert.equal((await request(targetId, "relink", {markers}, "wrong")).status, 401);
  assert.equal((await request(targetId, "relink", {markers}, capture.token)).status, 403);
  assert.equal((await request(sourceId, "relink", {markers}, reader.token)).status, 401);
  assert.equal((await request(targetId, "refresh", {markers}, reader.token)).status, 422);
  const response = await request(targetId, "relink", {markers}, reader.token);
  const linked = await response.json();
  assert.equal(response.status, 200, JSON.stringify(linked));
  assert.deepEqual(linked.repaired, [markers.length - 1]);
  assert.deepEqual(linked.sources, [
    {sourceId: persistedId, status: "linked", itemId: persistedId, matchedBy: "id"},
    {sourceId: oldDoi, status: "linked", itemId: newDoi, matchedBy: "doi"},
    {sourceId: oldUrl, status: "linked", itemId: newUrl, matchedBy: "url"},
    {sourceId: missingId, status: "embedded"},
    {sourceId: duplicateId, status: "ambiguous"},
    {sourceId: sharedUrlId, status: "embedded"},
    {sourceId: changedDoi, status: "embedded"},
    {sourceId: legacyId, status: "linked", itemId: newDoi, matchedBy: "doi"}
  ]);
  assert.equal(linked.bibliography.length, 7);
  assert.match(linked.bibliography.join("\n"), /Receiving library title/);
  assert.match(linked.bibliography.join("\n"), /A source outside the receiving library/);
  const moved = linked.occurrences.map(entry => decodeTransfer(entry.marker));
  assert.equal(moved[0].items[0].title, "Receiving library title");
  assert.deepEqual(moved[2].clusters[0].references[0],
    {id: newDoi, locator: "12", label: "page", prefix: "see", "suppress-author": true});
  assert.deepEqual(moved[2].items, [{id: newDoi, type: "book", title: "Receiving library study", DOI: "doi:10.5100/study"}]);
  assert.deepEqual(moved[4], decodeTransfer(markers[4]));
  assert.equal(await target.changeCursor(), cursor);
  const divergent = decodeTransfer(markers[4]);
  divergent.items[0].title = "An unverified change";
  const conflicted = await request(targetId, "relink", {markers: [markers[4], encodeTransfer(divergent)]}, reader.token);
  assert.equal(conflicted.status, 422);
  assert.match((await conflicted.json()).error, /Conflicting snapshots for source/);

  await target.patch(newDoi, randomUUID(), 1, {title: "Edited after transfer"});
  const updated = await request(targetId, "relink", {markers: linked.occurrences.map(entry => entry.marker)}, reader.token);
  assert.equal(updated.status, 200);
  const next = await updated.json();
  assert.deepEqual(next.repaired, []);
  assert.match(next.bibliography.join("\n"), /Edited after transfer/);
  assert.equal(decodeTransfer(next.occurrences[8].marker).items[0].id, newDoi);
});
