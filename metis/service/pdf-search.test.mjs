import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {api} from "./server.mjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";

test("PDF search indexes uploads without a model, filters access and hides unlinked versions", {timeout: 25000}, async t => {
  const scope = randomUUID(), token = randomUUID(), item = randomUUID(), collection = randomUUID();
  const path = await mkdtemp(join(tmpdir(), "metis-search-pdf-"));
  const connection = process.env.DATABASE_URL;
  const library = await openLibrary(connection, scope), sql = database(connection);
  const server = api(library, scope, token, path, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await sql.destroy(); await rm(path, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  function request(route, {method = "GET", body, credential = token} = {}) {
    return fetch(base + route, {method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": randomUUID()}});
  }
  async function until(condition) {
    const stop = Date.now() + 10000;
    while (Date.now() < stop) {
      const value = await condition();
      if (value) return value;
      await delay(50);
    }
    assert.fail("PDF index did not reach the expected state");
  }
  const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // Attach metadata first to reproduce a job that ran before its bytes arrived.
  const data = {title: "Archived report", type: "report", tags: ["Archive"], attachments: [{name: "Scan.pdf", sha256}]};
  await library.put(item, randomUUID(), 0, data);
  await until(() => sql("metis_jobs").where({library: scope, index_sha: sha256, state: "failed"}).first("id"));
  const response = await request("/blobs/" + sha256, {method: "PUT", body: bytes});
  assert.equal(response.status, 200);
  const matches = "/search?q=ARCHIVE+1974";
  const result = await until(async () => {
    const found = await (await request(matches)).json();
    return found.hits.length ? found : null;
  });
  assert.deepEqual(result, {hits: [{itemId: item, title: data.title, sha256, page: 2,
    method: "ocr", snippet: "Scanned evidence confirms the archive opened in 1974. A second line verifies page level extraction."}], next: null});
  const change = (await library.changes("0")).find(change => change.kind === "pdf-index");
  assert.deepEqual(change.attachments, [{itemId: item, sha256}]);
  assert.equal((await library.searchPdfs("native research")).hits[0].page, 1);
  assert.deepEqual((await library.searchPdfs("native archive")).hits, []);
  assert.deepEqual(await library.searchPdfs("archive definitelyabsent"), {hits: [], next: null});
  assert.equal((await request(matches + "&after=invalid")).status, 400);
  assert.equal((await request(matches + "&after=")).status, 400);
  const capture = await library.members.issue({name: "Capture", role: "capture"});
  assert.equal((await request(matches, {credential: capture.token})).status, 403);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  assert.deepEqual(await (await request(matches, {credential: reader.token})).json(), result);
  assert.equal((await request("/search/index", {method: "POST", credential: reader.token})).status, 403);
  await library.members.revoke(reader.id);
  assert.equal((await request(matches, {credential: reader.token})).status, 401);
  await library.collections.put(collection, randomUUID(), {name: "Read later", baseRevision: 0});
  assert.equal((await library.searchPdfs("archive", {collection})).hits.length, 0);
  await library.collections.membership(collection, item, randomUUID(), true);
  assert.equal((await library.searchPdfs("archive", {collection, tag: "archive"})).hits.length, 1);
  const olderItem = randomUUID(), olderDigest = "12".repeat(32);
  const untyped = {title: "Earlier attachment", type: "book", attachments: [{sha256: olderDigest}]};
  await library.put(olderItem, randomUUID(), 0, untyped);
  await sql("metis_items").where({library: scope, id: olderItem})
    .update({payload: JSON.stringify({...untyped, attachments: [{sha256: olderDigest, name: "Earlier.pdf"}]})});
  const backfill = await request("/search/index", {method: "POST"});
  assert.equal(backfill.status, 202);
  const queued = await backfill.json();
  assert.equal(queued.jobs.length, 1);
  assert.deepEqual(await (await request("/search/index", {method: "POST"})).json(), {jobs: [], next: null});

  // Multiple references reuse the same extracted text. Paging retains each
  // individual reference match and excludes the last item on resumption.
  for (let n = 0; n < 50; n++) await library.put(randomUUID(), randomUUID(), 0, data);
  assert.equal(await sql("metis_jobs").where({library: scope, index_sha: sha256}).count("* as total").first().then(row => Number(row.total)), 1);
  const first = await library.searchPdfs("archive 1974");
  assert.equal(first.hits.length, 50);
  const second = await library.searchPdfs("archive 1974", {after: first.next});
  assert.equal(second.hits.length, 1);
  assert.ok(!first.hits.some(hit => hit.itemId === second.hits[0].itemId));
  assert.equal(second.next, null);
  await library.patch(item, randomUUID(), 1, {attachments: []});
  assert.equal((await library.searchPdfs("archive", {collection})).hits.length, 0);
  const other = await openLibrary(connection, randomUUID());
  try { assert.deepEqual(await other.searchPdfs("archive 1974"), {hits: [], next: null}); }
  finally { await other.close(); }
});

test("a frequent PDF search term still finds linked pages beyond the sampling window", async t => {
  const scope = randomUUID(), item = randomUUID(), job = randomUUID();
  const connection = process.env.DATABASE_URL;
  const library = await openLibrary(connection, scope), db = database(connection);
  t.after(async () => { await library.close(); await db.destroy(); });
  const word = "frequent";
  const term = createHash("sha256").update(word).digest("hex").slice(0, 32);
  const unlinked = "0".repeat(64), linked = "f".repeat(64);
  await library.put(item, randomUUID(), 0, {type: "report", title: "Linked report", attachments: [{sha256: linked}]});
  for (let start = 1; start <= 4097; start += 500) {
    const pages = Array.from({length: Math.min(500, 4098 - start)}, (_, i) => ({
      library: scope, sha256: unlinked, page: start + i
    }));
    await db("metis_pdf_pages").insert(pages.map(key => ({
      ...key, text: word, method: "pdf-text", truncated: false, created_ms: 1, job
    })));
    await db("metis_pdf_terms").insert(pages.map(key => ({...key, term})));
  }
  const key = {library: scope, sha256: linked, page: 1};
  await db("metis_pdf_pages").insert({...key, text: word, method: "pdf-text", truncated: false, created_ms: 1, job});
  await db("metis_pdf_terms").insert({...key, term});
  const result = await library.searchPdfs(word);
  assert.deepEqual(result.hits.map(hit => [hit.itemId, hit.sha256, hit.page]), [[item, linked, 1]]);
  assert.equal(result.next, null);
});

test("research ranks all query words on a page outside a common word's sample", async t => {
  const [scope, job, fillerItem, partialItem, completeItem] = Array.from({length: 5}, randomUUID);
  const connection = process.env.DATABASE_URL;
  const library = await openLibrary(connection, scope), db = database(connection);
  t.after(async () => { await library.close(); await db.destroy(); });
  const common = "frequent", rare = "evidence";
  const filler = "0".repeat(64), partial = "1".repeat(64), complete = "f".repeat(64);
  for (const [id, sha256] of [[fillerItem, filler], [partialItem, partial], [completeItem, complete]]) {
    await library.put(id, randomUUID(), 0, {type: "report", title: "Indexed source", attachments: [{sha256}]});
  }
  const pages = Array.from({length: 4097}, (_, index) => ({sha256: filler, page: index + 1, text: common}));
  pages.push({sha256: partial, page: 1, text: rare}, {sha256: complete, page: 2, text: `${common} ${rare}`});
  const term = word => createHash("sha256").update(word).digest("hex").slice(0, 32);
  for (let offset = 0; offset < pages.length; offset += 500) {
    const batch = pages.slice(offset, offset + 500);
    await db.transaction(async tx => {
      await tx("metis_pdf_pages").insert(batch.map(row => ({...row, library: scope, method: "pdf-text", truncated: false, created_ms: 1, job})));
      await tx("metis_pdf_terms").insert(batch.flatMap(({sha256, page, text}) => text.split(" ")
        .map(word => ({library: scope, sha256, page, term: term(word)}))));
    });
  }
  const query = `${common} ${rare}`;
  assert.deepEqual((await library.searchPdfs(query)).hits.map(hit => [hit.itemId, hit.page]), [[completeItem, 2]]);
  const request = {mode: "analyse", question: "What is the strongest available evidence?", sourceSearch: {query, limit: 1}};
  const runtime = {provider: {url: new URL("http://127.0.0.1:1/chat"), model: "ranking-fixture"}};
  const id = randomUUID();
  const submit = key => library.jobs.submit(key, request, undefined, runtime);
  const original = await submit(id);
  const anchors = result => result.input.sources.map(({itemId, sha256, matchedPage}) => ({itemId, sha256, matchedPage}));
  assert.deepEqual(anchors(original), [{itemId: completeItem, sha256: complete, matchedPage: 2}]);

  await library.setTrash(completeItem, randomUUID(), {baseRevision: 1, trashed: true});
  assert.deepEqual(anchors(await submit(randomUUID())), [{itemId: partialItem, sha256: partial, matchedPage: 1}]);
  assert.deepEqual(await submit(id), original);
});
