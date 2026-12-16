import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {api} from "./server.mjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import specialistSearch from "./migrations/038_specialist_search.cjs";
import {insertReferenceTerms, referenceTermRows} from "./reference-search.mjs";

test("reference search finds scoped citation fields and maintains its index on edits", async t => {
  const scope = randomUUID(), token = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const other = await openLibrary(process.env.DATABASE_URL, randomUUID());
  const server = api(library, scope, token, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await Promise.all([library.close(), other.close()]); });
  const origin = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/items?";
  const reader = await library.members.issue({name: "Library reader", role: "reader"});
  const capture = await library.members.issue({name: "Browser capture", role: "capture"});
  const request = (q, options, credential = reader.token) =>
    fetch(origin + new URLSearchParams({q, mode: "metadata", ...options}), {headers: {authorization: "Bearer " + credential}});
  async function matches(q, options) {
    const response = await request(q, options);
    assert.equal(response.status, 200);
    return (await response.json()).items.map(item => item.id);
  }
  const [book, chapter, otherBook, collection] = Array.from({length: 4}, randomUUID);
  const first = {type: "book", title: "Water records 100%_", author: [{given: "Ana", family: "García"}],
    editor: [{literal: "Field Archive Board"}], "container-title": "Rivers and archives",
    publisher: "Éditions du Fleuve", issued: {"date-parts": [[2020, 5]]}, ISBN: "0-306-40615-2",
    DOI: "10.5100/river.edition", URL: "https://publisher.example/catalogue#book",
    tags: ["Field work"], note: "Private-notesentinel", zotero: {path: "archivesentinel"}};
  await library.put(book, randomUUID(), 0, first);
  await library.put(chapter, randomUUID(), 0, {type: "chapter", title: "Archive notes", author: [{literal: "水文学研究所"}],
    ISBN: "978-0-306-40615-7"});
  await library.put(otherBook, randomUUID(), 0, {type: "book", title: "Coastal archive",
    author: [{family: "García"}], publisher: "North Press", tags: ["Field work"]});
  await other.put(randomUUID(), randomUUID(), 0, {...first, title: "Another tenant's copy"});
  await library.collections.put(collection, randomUUID(), {baseRevision: 0, name: "Waters"});
  await library.collections.membership(collection, book, randomUUID(), true);
  assert.deepEqual(await matches("Garcia editions 2020"), [book]);
  assert.deepEqual(await matches("field fleu"), [book]);
  assert.deepEqual(await matches("rivers archive"), [book]);
  assert.deepEqual(await matches("board"), [book]);
  assert.deepEqual(await matches("水文学"), [chapter]);
  assert.deepEqual(await matches("DOI: https://doi.org/10.5100/River.Edition"), [book]);
  assert.deepEqual(await matches("https://publisher.example/catalogue#different"), [book]);
  assert.deepEqual((await matches("ISBN-13: 978-0-306-40615-7")).sort(), [book, chapter].sort());
  assert.deepEqual(await matches("garcia", {tag: "FIELD WORK", collection}), [book]);
  assert.deepEqual(await matches("garcia", {collection: randomUUID()}), []);
  assert.deepEqual(await matches("garcia", {mode: "title"}), []);
  assert.deepEqual(await matches("%_", {mode: "title"}), [book]);
  assert.deepEqual(await matches("%_"), []);
  assert.deepEqual(await matches("notesentinel"), []);
  assert.deepEqual(await matches("archivesentinel"), []);
  assert.equal((await request("garcia", {}, capture.token)).status, 403);
  assert.equal((await request("garcia", {}, "bad-token")).status, 401);
  assert.equal((await request("garcia", {mode: "unknown"})).status, 400);

  await library.patch(book, randomUUID(), 1, {author: [{family: "Núñez"}], publisher: "South Press"},
    undefined, ["ISBN", "DOI", "URL"]);
  assert.deepEqual(await matches("garcia", {collection}), []);
  assert.deepEqual(await matches("nunez south press "), [book]);
  assert.deepEqual(await matches("fleu"), []);
  assert.deepEqual(await matches("10.5100/river.edition"), []);
  assert.deepEqual(await matches("0-306-40615-2"), [chapter]);
  assert.deepEqual(await matches("https://publisher.example/catalogue"), []);
});

test("specialist metadata search upgrades existing postings and tracks creator edits", async t => {
  const scope = randomUUID(), id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const db = database(process.env.DATABASE_URL);
  t.after(async () => {
    await library.close();
    try { await db("metis_items").where({library: scope}).delete(); }
    finally { await db.destroy(); }
  });
  const data = {type: "motion_picture", title: "Tidal survey reels", director: [{given: "Renée", family: "Okafor"}],
    "script-writer": [{literal: "Sounding Lab"}], medium: "Celluloid"};
  const olderRows = Array.from({length: 2050}, (_, index) => ({library: scope,
    id: "00000000-0000-4000-8000-" + String(index).padStart(12, "0"), title: "Earlier record", revision: 1,
    payload: JSON.stringify({type: "book", title: "Earlier record"})}));
  for (let offset = 0; offset < olderRows.length; offset += 500) {
    await db("metis_items").insert(olderRows.slice(offset, offset + 500));
  }
  await library.put(id, randomUUID(), 0, data);
  // Recreate the postings left by an older gateway for this saved reference.
  await db.transaction(async tx => {
    await tx("metis_reference_terms").where({library: scope, item: id}).delete();
    await insertReferenceTerms(tx, referenceTermRows(scope, id, {type: data.type, title: data.title}));
  });
  const matches = async q => (await library.list(null, q, {mode: "metadata"})).items.map(item => item.id);
  assert.deepEqual(await matches("tidal survey"), [id]);
  assert.deepEqual(await matches("renee okafor"), []);

  await specialistSearch.up(db);
  await specialistSearch.up(db);
  assert.deepEqual(await matches("tidal survey"), [id]);
  assert.deepEqual(await matches("renee okafor celluloid"), [id]);
  assert.deepEqual(await matches("sounding lab"), [id]);
  assert.equal((await library.get(id)).revision, 1);

  await library.patch(id, randomUUID(), 1, {director: [{family: "Takahashi"}]});
  assert.deepEqual(await matches("renee okafor"), []);
  assert.deepEqual(await matches("takahashi"), [id]);
  assert.deepEqual(await matches("sounding lab"), [id]);
});

test("metadata prefix search pages through each reference once", async t => {
  const library = await openLibrary(process.env.DATABASE_URL, randomUUID());
  t.after(() => library.close());
  const ids = Array.from({length: 53}, randomUUID).sort();
  await Promise.all(ids.map(id => library.put(id, randomUUID(), 0, {type: "book", title: "Waters",
    author: [{family: "Waterson"}]})));
  const list = (after, input) => library.list(after, input, {mode: "metadata"});
  const first = await list(null, "wat");
  assert.deepEqual(first.items.map(item => item.id), ids.slice(0, 50));
  assert.equal(first.next, ids[49]);
  const last = await list(first.next, "wat");
  assert.deepEqual(last.items.map(item => item.id), ids.slice(50));
  assert.equal(last.next, null);
  assert.deepEqual((await list(null, "wat ")).items, []);

  const terms = Array.from({length: 77}, (_, index) => "w" + index);
  const long = randomUUID(), similar = randomUUID();
  await library.put(long, randomUUID(), 0, {type: "book", title: terms.join(" ")});
  await library.put(similar, randomUUID(), 0, {type: "book", title: terms.slice(1).join(" ")});
  assert.deepEqual((await list(null, terms.join(" "))).items.map(item => item.id), [long]);
  assert.deepEqual((await list(null, terms.slice(0, 30).join(" ") + " absent ")).items, []);
});

test("common metadata prefixes keep stable pages and honor library filters", async t => {
  const scope = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const db = database(process.env.DATABASE_URL);
  t.after(async () => { await library.close(); await db.destroy(); });
  const ids = Array.from({length: 4200}, (_, index) => "00000000-0000-4000-8000-" + String(index).padStart(12, "0"));
  for (let offset = 0; offset < ids.length; offset += 300) {
    const batch = ids.slice(offset, offset + 300).map((id, index) => ({id, type: "book", title: "Field record",
      author: [{family: "Waterson"}], genre: (offset + index) % 3 ? "Digital biography" : "History"}));
    await db.transaction(async tx => {
      await tx("metis_items").insert(batch.map(data => ({library: scope, id: data.id, title: data.title, revision: 1, payload: JSON.stringify(data)})));
      await insertReferenceTerms(tx, batch.flatMap(data => referenceTermRows(scope, data.id, data)));
    });
  }
  // A reference with two distinct matching tokens still occupies one result.
  await library.patch(ids[2], randomUUID(), 1, {author: [{family: "Waterson"}, {family: "Waters"}]});
  await library.setTrash(ids[3], randomUUID(), {baseRevision: 1, trashed: true});
  const kept = ids.filter(id => id !== ids[3]);
  const list = (after, filters = {}) => library.list(after, "wat", {mode: "metadata", ...filters});
  const first = await list(null);
  assert.deepEqual(first.items.map(row => row.id), kept.slice(0, 50));
  assert.equal(first.next, kept[49]);
  assert.deepEqual((await list(first.next)).items.map(row => row.id), kept.slice(50, 100));
  assert.deepEqual((await list(null, {view: "trash"})).items.map(row => row.id), [ids[3]]);
  const collection = randomUUID(), chosen = ids.at(-1);
  await library.patch(chosen, randomUUID(), 1, {tags: ["Target"]});
  await library.collections.put(collection, randomUUID(), {baseRevision: 0, name: "Waters"});
  await library.collections.membership(collection, chosen, randomUUID(), true);
  const filtered = await list(first.next, {collection, tag: "target"});
  assert.deepEqual(filtered.items.map(row => row.id), [chosen]);
  assert.equal(filtered.next, null);

  const digitalIds = ids.filter((_, index) => index % 3);
  const digital = (after, filters = {}) => library.list(after, "digital biography wat", {mode: "metadata", ...filters});
  const digitalFirst = await digital(null);
  assert.deepEqual(digitalFirst.items.map(row => row.id), digitalIds.slice(0, 50));
  assert.equal(digitalFirst.next, digitalIds[49]);
  assert.deepEqual((await digital(digitalFirst.next)).items.map(row => row.id), digitalIds.slice(50, 100));
  assert.deepEqual((await digital(digitalFirst.next, {collection, tag: "target"})).items.map(row => row.id), [chosen]);
  assert.deepEqual((await library.list(null, "digital history wat", {mode: "metadata"})).items, []);
});
