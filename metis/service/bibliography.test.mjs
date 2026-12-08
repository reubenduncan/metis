import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("CSL JSON transfers metadata and citation IDs across libraries without replacing existing records", async t => {
  const sourceId = randomUUID(), targetId = randomUUID(), token = randomUUID();
  const source = await openLibrary(process.env.DATABASE_URL, sourceId);
  t.after(() => source.close());
  const target = await openLibrary(process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL, targetId);
  t.after(() => target.close());
  const libraries = new Map([[sourceId, source], [targetId, target]].map(([id, library]) =>
    [id, libraryContext(library, id, tokenDigest(token), "/unused")]));
  const server = apiServer(id => libraries.get(id), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  const send = (library, path, {data, credential = token, key = randomUUID()} = {}) =>
    fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + library + path, {
      method: data ? "POST" : "GET", body: data && JSON.stringify(data),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": key}
    });
  const [id, localNote, discarded] = Array.from({length: 3}, randomUUID);
  const book = {id, type: "book", title: "A scientific atlas", publisher: "Field Society", ISBN: "9780306406157",
    author: [{literal: "North Sea Observatory"}], editor: [{given: "Lina", family: "Waal", "non-dropping-particle": "van"}],
    issued: {"date-parts": [[1983, 3], [1984, 1]]}, abstract: "Survey results", volume: "3", "title-short": "Atlas",
    "number-of-pages": "240"};
  const {"title-short": shortTitle, ...legacy} = book;
  await source.put(id, randomUUID(), 0, {...legacy, "number-of-pages": 240, shortTitle,
    URL: "file:///private/atlas.pdf", note: "Private notes", annote: "Private annotations", tags: ["internal"],
    custom: {secret: "internal"}, attachments: [{name: "/private/atlas.pdf"}], zotero: {key: "INTERNAL"}});
  await source.put(localNote, randomUUID(), 0, {type: "document", title: "Standalone note", zotero: {type: "note"}});
  await source.put(discarded, randomUUID(), 0, {type: "book", title: "Discarded work"});
  await source.setTrash(discarded, randomUUID(), {baseRevision: 1, trashed: true});
  const {token: reader} = await source.members.issue({name: "Reader", role: "reader"});
  const {token: capture} = await source.members.issue({name: "Browser capture", role: "capture"});
  assert.equal((await send(sourceId, "/bibliography", {credential: capture})).status, 403);
  assert.equal((await send(sourceId, "/bibliography?after=invalid", {credential: reader})).status, 400);
  const page = await (await send(sourceId, "/bibliography", {credential: reader})).json();
  assert.deepEqual(page, {items: [book], next: null});

  const external = {id: 18, title: "Public river records", type: "report", "collection-editor": [{family: "López"}],
    "event-date": {"date-parts": [["2020", "5"]], circa: true}, accessed: {raw: "2021-06-02"},
    URL: "https://example.org/records#report", language: "en", attachments: ["private.pdf"]};
  const data = {items: [book, external]};
  const key = randomUUID();
  const before = await target.changeCursor();
  const {token: editor} = await target.members.issue({name: "Editor", role: "editor"});
  const {token: readTarget} = await target.members.issue({name: "Read only", role: "reader"});
  const parse = (format, body, {credential = editor, type = "text/plain; charset=utf-8"} = {}) =>
    fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + targetId + "/bibliography/parse/" + format, {
      method: "POST", body, headers: {authorization: "Bearer " + credential, "content-type": type}
    });
  for (const format of ["ris", "bibtex"]) {
    const exported = await send(sourceId, "/bibliography/export/" + format, {credential: reader});
    assert.equal(exported.status, 200);
    const {parts, report} = await exported.json(), formatted = parts.join("");
    assert.equal(report.converted, 1);
    assert.ok(formatted.includes(id));
    assert.doesNotMatch(formatted, /private|Standalone note|Discarded work/i);
    assert.equal((await parse(format, formatted, {credential: readTarget})).status, 403);
    const replied = await parse(format, formatted);
    assert.equal(replied.status, 200);
    const parsed = await replied.json();
    assert.equal(parsed.report.converted, 1);
    assert.equal(parsed.items[0].id, id);
    assert.equal(parsed.items[0].title, book.title);
    assert.equal(await target.changeCursor(), before);
  }
  assert.equal((await send(sourceId, "/bibliography/export/ris", {credential: capture})).status, 403);
  assert.equal((await parse("other", "text")).status, 400);
  assert.equal((await parse("ris", "{}", {type: "application/json"})).status, 415);
  assert.equal((await parse("ris", Buffer.from([0xc3, 0x28]))).status, 422);
  assert.equal((await parse("bibtex", "No references")).status, 422);
  const importBatch = (options = {}) => send(targetId, "/bibliography/import", {data, credential: editor, ...options});
  assert.equal((await importBatch({credential: readTarget})).status, 403);
  assert.equal((await importBatch({data: {items: Array(101).fill(book)}})).status, 400);
  const rejected = await importBatch({data: {items: [book, {type: "book"}]}});
  assert.equal(rejected.status, 422);
  assert.match((await rejected.json()).error, /Reference 2/);
  assert.equal(await target.changeCursor(), before);
  assert.equal((await send(targetId, "/items/" + id)).status, 404);

  const replies = await Promise.all([importBatch({key}), importBatch({key})]);
  for (const reply of replies) assert.equal(reply.status, 200);
  const [receipt, replay] = await Promise.all(replies.map(reply => reply.json()));
  assert.deepEqual(replay, receipt);
  const [first, second] = receipt.items;
  assert.deepEqual(first, {id, status: "imported"});
  assert.equal(second.status, "imported");
  assert.match(second.id, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(receipt.kind, "bibliography-import");
  assert.equal(receipt.cursor, (BigInt(before) + 1n).toString());
  assert.deepEqual((await (await send(targetId, "/changes?after=" + before)).json()).changes, [receipt]);
  assert.deepEqual((await target.get(id)).data, book);
  const normalized = (await target.get(second.id)).data;
  assert.deepEqual(normalized["event-date"], {"date-parts": [[2020, 5]], circa: true});
  assert.deepEqual(normalized.accessed, {literal: "2021-06-02"});
  assert.equal(normalized.attachments, undefined);
  assert.equal((await target.list(null, "field society", {mode: "metadata"})).items[0].id, id);

  const {styleVersion, localeVersion} = await (await send(sourceId, "/citations/styles")).json();
  const markerInput = {version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion,
    clusters: [{id: "atlas", references: [{id, locator: "12"}]}]};
  const {marker} = await (await send(sourceId, "/citations/export", {data: markerInput})).json();
  assert.match(marker, /^\[\[METIS-CITES/);
  await target.patch(id, randomUUID(), 1, {title: "Receiving library edit"});
  const linked = await send(targetId, "/citations/relink", {data: {markers: [marker]}, credential: readTarget});
  const result = await linked.json();
  assert.deepEqual(result.sources, [{sourceId: id, itemId: id, status: "linked", matchedBy: "id"}]);
  assert.match(result.bibliography[0], /Receiving library edit/);
  await target.setTrash(second.id, randomUUID(), {baseRevision: 1, trashed: true});
  const repeated = await importBatch({data: {items: [{...book, id: id.toUpperCase()}, {...external, id: 649}]}});
  assert.deepEqual((await repeated.json()).items, [{id, status: "present"}, {id: second.id, status: "trashed"}]);
  assert.equal((await target.get(id)).data.title, "Receiving library edit");
  assert.equal((await target.get(second.id)).trashed, true);
  assert.equal((await importBatch({key, data: {items: [{...book, title: "Different"}]}})).status, 409);
});
