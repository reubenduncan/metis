import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {decodeTransfer, encodeTransfer} from "../citations/manifest.mjs";
import {catalog} from "../citations/render.mjs";
import {libraryContext} from "./context.mjs";
import {bookIsbns} from "./isbns.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("ISBN normalization validates legacy and current numbers, including catalogue qualifiers", () => {
  const ISBN = "ISBN‑10: 0‑306‑40615‑2 (hardcover); ISBN 978 0 306 40615 7; 080442957x 979-10-90636-07-1";
  assert.deepEqual(bookIsbns({type: "book", ISBN}), ["9780306406157", "9780804429573", "9791090636071"]);
  assert.deepEqual(bookIsbns({type: "chapter", ISBN}), []);
  assert.deepEqual(bookIsbns({type: "book",
    ISBN: "ISBN (invalid) 9780306406157; 9780306406158; 0306406153; 9790000000001"}), []);
});

test("ISBN relinks preserve editions and URL relinks distinguish reference types", async t => {
  const libraryId = randomUUID(), token = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, libraryId);
  const context = libraryContext(library, libraryId, tokenDigest(token), "/unused");
  const server = apiServer(id => id === libraryId ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });

  const {styleVersion, localeVersion} = catalog();
  const settings = {version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion};
  const marker = (type, title, ISBN, fields = {}) => {
    const id = randomUUID();
    return encodeTransfer({...settings, items: [{id, type, title, ISBN, ...fields}],
      clusters: [{id: randomUUID(), references: [{id}]}]});
  };
  async function relink(...markers) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + libraryId + "/citations/relink", {
      method: "POST", headers: {authorization: "Bearer " + token, "content-type": "application/json"},
      body: JSON.stringify({markers})
    });
    const transfer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(transfer));
    return transfer;
  }
  const book = randomUUID(), format = randomUUID(), chapter = randomUUID();
  const URL = "https://publisher.example/book";
  const ISBN = "978-0-306-40615-7";
  const older = marker("book", "Original book", "ISBN-10: 0-306-40615-2");
  const alternate = marker("book", "Other binding", "ISBN 080442957X");
  const both = marker("book", "One record for two bindings", "0306406152; 080442957X");
  const anotherEdition = marker("book", "A different edition", "9791090636071", {URL});
  const chapterMarker = marker("chapter", "A chapter", ISBN);
  const publisherCopy = marker("book", "A book with publisher metadata", ISBN, {DOI: "10.5100/publisher"});
  await library.put(book, randomUUID(), 0, {type: "book", title: "Receiving book", ISBN: ISBN + "; 9780804429573", URL});
  await library.put(chapter, randomUUID(), 0, {type: "chapter", title: "Local chapter", ISBN});
  const result = await relink(older, alternate, both, anotherEdition, chapterMarker, publisherCopy);
  assert.deepEqual(result.sources.map(({status}) => status), ["linked", "linked", "linked", "embedded", "embedded", "linked"]);
  assert.ok(result.sources.slice(0, 3).every(source => source.itemId === book && source.matchedBy === "isbn"));
  assert.equal(result.sources[5].matchedBy, "isbn");
  assert.equal(result.bibliography.length, 3);
  assert.equal(decodeTransfer(result.occurrences[0].marker).items[0].title, "Receiving book");
  assert.equal(result.occurrences[3].marker, anotherEdition);
  assert.equal(result.occurrences[4].marker, chapterMarker);
  const foreign = randomUUID();
  const open = (query, id = foreign) => fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${libraryId}/items/${id}/link?` +
    new URLSearchParams(query), {headers: {authorization: "Bearer " + token}});
  assert.deepEqual(await (await open({isbn: "9780306406157"})).json(), {id: book, matchedBy: "isbn"});
  assert.deepEqual(await (await open({doi: "10.5100/publisher", isbn: "9780306406157"})).json(), {id: book, matchedBy: "isbn"});
  assert.equal((await open({isbn: "9780306406158"})).status, 400);
  assert.equal((await open({doi: "invalid"})).status, 400);
  assert.equal((await open([["isbn", "9780306406157"], ["isbn", "9780804429573"]])).status, 400);
  assert.deepEqual(await (await open({isbn: "9780306406157"}, chapter)).json(), {id: chapter, matchedBy: "id"});

  await library.put(format, randomUUID(), 0, {type: "book", title: "Separate binding entry", ISBN: "080442957X"});
  assert.deepEqual((await relink(alternate, both)).sources.map(({status}) => status), ["ambiguous", "ambiguous"]);
  assert.equal((await open({isbn: "9780306406157,9780804429573"})).status, 409);
  await library.patch(book, randomUUID(), 1, {ISBN});
  assert.equal((await relink(alternate)).sources[0].itemId, format);
  assert.equal((await relink(both)).sources[0].status, "ambiguous");
  await library.patch(book, randomUUID(), 2, {type: "chapter"});
  assert.equal((await relink(older)).sources[0].status, "embedded");
  assert.equal((await open({isbn: "9780306406157"})).status, 404);
  assert.equal((await relink(both)).sources[0].itemId, format);
  await library.patch(book, randomUUID(), 3, {type: "book", DOI: "10.5100/receiving"});
  const matchingDoi = marker("book", "A book with the receiving DOI", "080442957X", {DOI: "10.5100/receiving"});
  const byNumber = await relink(older, publisherCopy, matchingDoi);
  assert.equal(byNumber.sources[0].itemId, book);
  assert.equal(byNumber.sources[1].status, "embedded");
  assert.equal(byNumber.sources[2].itemId, book);
  assert.equal(byNumber.sources[2].matchedBy, "doi");
  assert.equal((await open({doi: "10.5100/publisher", isbn: "9780306406157"})).status, 404);
  assert.deepEqual(await (await open({doi: "10.5100/RECEIVING", isbn: "9780804429573"})).json(), {id: book, matchedBy: "doi"});
  await library.put(randomUUID(), randomUUID(), 0, {type: "book", title: "Another copy", DOI: "10.5100/receiving"});
  assert.equal((await open({doi: "10.5100/receiving", isbn: "9780306406157"})).status, 409);

  const website = randomUUID(), webUrl = "https://repository.example/guide?version=2";
  await library.put(website, randomUUID(), 0, {type: "webpage", title: "Local web capture", URL: webUrl + "#intro"});
  const urlDigest = createHash("sha256").update(webUrl).digest("hex");
  assert.deepEqual(await (await open({urlDigest, type: "webpage"})).json(), {id: website, matchedBy: "url"});
  await library.patch(website, randomUUID(), 1, {DOI: "10.5100/enriched-guide"});
  const chapterAtUrl = randomUUID();
  await library.put(chapterAtUrl, randomUUID(), 0, {type: "chapter", title: "Chapter on the same page", URL: webUrl});
  await library.put(randomUUID(), randomUUID(), 0, {type: "WEBPAGE", title: "Legacy type with different case", URL: webUrl});
  assert.deepEqual(await (await open({urlDigest, type: "webpage"})).json(), {id: website, matchedBy: "url"});
  assert.deepEqual(await (await open({urlDigest, type: "chapter"})).json(), {id: chapterAtUrl, matchedBy: "url"});
  assert.equal((await open({urlDigest, type: "book"})).status, 404);
  assert.equal((await open({urlDigest})).status, 400);
  assert.equal((await open({urlDigest, type: "webpage", doi: "10.5100/receiving"})).status, 400);
  const duplicateWebsite = randomUUID();
  await library.put(duplicateWebsite, randomUUID(), 0, {type: "webpage", title: "Another capture of the guide", URL: webUrl});
  assert.equal((await open({urlDigest, type: "webpage"})).status, 409);
  assert.deepEqual(await (await open({urlDigest, type: "chapter"})).json(), {id: chapterAtUrl, matchedBy: "url"});
  await library.setTrash(duplicateWebsite, randomUUID(), {baseRevision: 1, trashed: true});
  assert.deepEqual(await (await open({urlDigest, type: "webpage"})).json(), {id: website, matchedBy: "url"});
});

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
    put(target, newUrl, "Receiving library online book", {URL: scopedURL + "#local", DOI: "10.5100/online-book"}),
    put(target, randomUUID(), "A chapter on the same catalog page", {type: "chapter", URL: scopedURL}),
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
