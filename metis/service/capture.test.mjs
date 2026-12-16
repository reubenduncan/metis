import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {createServer, request as httpRequest} from "node:http";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WebSocket} from "ws";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {openLibrary} from "./library.mjs";
import {database} from "./database.mjs";
import {api, apiServer} from "./server.mjs";
import {libraryContext} from "./context.mjs";
import {tokenDigest} from "./members.mjs";
import {crossrefCatalog, dataciteCatalog, discoveryCatalog} from "./discovery.mjs";
import {offerDiscoveryResults} from "./discovery-evidence.mjs";
import {researchProvider, runDiscovery} from "./research.mjs";
import {identifiers} from "./identifiers.mjs";

const doi = "10.5555/metis.fixture";
const work = {DOI: doi, title: ["A research article"], type: "journal-article",
  author: [{given: "Ada", family: "Lovelace"}], "container-title": ["Example Journal"],
  issued: {"date-parts": [[2020, 2, 29]]}};

test("direct PDF uploads append safely, preserve write receipts, and require an editor", async t => {
  const [scope, token, item] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-attach-pdf-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), root);
  const server = apiServer(id => id === scope ? context : null, {ready: library.ready, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  await library.put(item, randomUUID(), 0, {type: "book", title: "Shared source", attachments: [{name: "Imported sidecar"}]});
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capturer = await library.members.issue({name: "Capture", role: "capture"});
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const second = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const send = (bytes, {credential = editor.token, id = item, sha256 = digest(bytes), key = randomUUID(), name = "Résumé.pdf"} = {}) =>
    fetch(`${base}/items/${id}/pdf/${sha256}`, {method: "PUT", body: bytes, headers: {
      authorization: "Bearer " + credential, "content-type": "application/pdf", "idempotency-key": key,
      "x-metis-filename": encodeURIComponent(name)
    }});
  assert.equal((await send(pdf, {credential: reader.token})).status, 403);
  assert.equal((await send(pdf, {credential: capturer.token})).status, 403);
  assert.equal((await send(pdf, {id: randomUUID()})).status, 404);
  assert.equal((await send(pdf, {sha256: digest(second)})).status, 422);
  assert.equal((await send(Buffer.from("not a PDF"))).status, 422);
  const key = randomUUID();
  const written = await Promise.all([send(pdf, {key}), send(second, {name: "Related.pdf"}),
    library.patch(item, randomUUID(), 1, {publisher: "Concurrent publisher"})]);
  assert.ok(written.slice(0, 2).every(response => response.status === 201));
  const first = await written[0].json();
  assert.deepEqual(await (await send(pdf, {key})).json(), first);
  assert.equal((await send(pdf, {key, name: "Changed.pdf"})).status, 409);
  const duplicate = await send(pdf, {name: "Another name.pdf"});
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).attached, false);
  const {revision, data} = await library.get(item);
  assert.equal(revision, 4);
  assert.equal(data.publisher, "Concurrent publisher");
  assert.deepEqual(data.attachments.sort((left, right) => left.name.localeCompare(right.name)), [
    {name: "Imported sidecar"}, {sha256: digest(second), name: "Related.pdf", contentType: "application/pdf", size: second.length},
    {sha256: digest(pdf), name: "Résumé.pdf", contentType: "application/pdf", size: pdf.length}
  ]);
  await library.setTrash(item, randomUUID(), {baseRevision: revision, trashed: true});
  assert.equal((await send(pdf)).status, 409);
});

test("importing a PDF creates its reference and index job atomically", async t => {
  const [scope, token, item, key] = Array.from({length: 4}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-import-pdf-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), root);
  const server = apiServer(id => id === scope ? context : null, {ready: library.ready, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Capture", role: "capture"});
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const upload = ({body = bytes, digest = sha256, credential = token, request = key} = {}) =>
    fetch(`${base}/pdf-imports/${item}/${digest}`, {method: "PUT", body, headers: {
      authorization: "Bearer " + credential, "content-type": "application/pdf", "idempotency-key": request,
      "x-metis-filename": encodeURIComponent("Field notes.PDF")
    }});
  assert.equal((await upload({credential: reader.token})).status, 403);
  assert.equal((await upload({credential: capture.token})).status, 403);
  assert.equal((await upload({body: Buffer.from("Not a PDF")})).status, 422);
  assert.equal((await upload({digest: "0".repeat(64)})).status, 422);
  assert.deepEqual((await library.list(null, "")).items, []);
  assert.equal(await library.jobs.claim({localOnly: true}), null);

  const requests = await Promise.all([upload(), upload()]);
  assert.ok(requests.every(response => response.status === 201));
  const [first, retried] = await Promise.all(requests.map(response => response.json()));
  assert.deepEqual(first, {id: item, revision: 1, sha256, attached: true, cursor: "1"});
  assert.deepEqual(retried, first);
  assert.deepEqual(await library.receipt(key), first);
  assert.equal((await upload({request: randomUUID()})).status, 409);
  const record = await library.get(item);
  assert.deepEqual(record.data, {id: item, title: "Field notes", type: "document",
    attachments: [{sha256, size: bytes.length, name: "Field notes.pdf", contentType: "application/pdf"}]});
  const index = await library.jobs.claim({localOnly: true});
  assert.equal(index.input.sources[0].itemId, item);
  assert.equal(index.input.sources[0].sha256, sha256);
  assert.equal(await library.jobs.claim({localOnly: true}), null);
  const blob = await fetch(`${base}/blobs/${sha256}`, {headers: {authorization: "Bearer " + reader.token}});
  assert.equal(blob.status, 200);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
});

test("Crossref discovery and capture preserve existing references, retries and permissions", async t => {
  const scope = randomUUID(), owner = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const capture = await db.members.issue({name: "Local Chromium", role: "capture"});
  const fetcher = async (url, options) => {
    assert.equal(url.origin, "https://api.crossref.org");
    assert.equal(options.redirect, "error");
    if (url.pathname === "/works/" + encodeURIComponent(doi)) return Response.json({message: work});
    assert.equal(url.searchParams.get("query.bibliographic"), "field studies");
    return Response.json({message: {items: [work]}});
  };
  const server = api(db, scope, owner, undefined, null, crossrefCatalog({enabled: true, fetcher}));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const request = (path, {token = owner, method = "GET", body, key = randomUUID()} = {}) => fetch(base + path, {
    method, body: JSON.stringify(body),
    headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": key}
  });
  const lookup = await request("/discovery?doi=" + encodeURIComponent("https://doi.org/10.5555/METIS.FIXTURE"));
  assert.equal(lookup.status, 200);
  const {results: [{data, evidence}]} = await lookup.json();
  assert.equal(data.DOI, doi);
  assert.deepEqual(data.author, [{family: "Lovelace", given: "Ada"}]);
  assert.equal(evidence.provider, "Crossref");
  assert.equal((await request("/discovery?q=field+studies")).status, 200);
  assert.equal((await (await request("/research/capabilities")).json()).modes.includes("discover"), false);
  const unavailable = await request("/jobs", {method: "POST", body: {mode: "discover", question: "Field studies?"}});
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).details.retryable, false);
  assert.equal((await request("/discovery?doi=https%3A%2F%2Fexample.test")).status, 400);
  assert.equal((await request("/session", {token: capture.token})).status, 200);
  for (const route of ["/items", "/changes", "/discovery?q=field+studies", "/research/capabilities", "/members"]) {
    assert.equal((await request(route, {token: capture.token})).status, 403);
  }
  const socket = new WebSocket(base.replace("http:", "ws:") + "/notes/" + randomUUID());
  await once(socket, "open");
  const denied = once(socket, "close");
  socket.send(JSON.stringify({type: "auth", token: capture.token}));
  assert.equal((await denied)[0], 1008);
  assert.equal((await request("/capture", {token: capture.token, method: "POST", body: {...data, URL: "file:///tmp/secret"}})).status, 400);
  const id = randomUUID();
  await db.put(id, randomUUID(), 0, {title: "Curated record", type: "book", DOI: "10.5555/METIS.FIXTURE"});
  const args = {token: capture.token, method: "POST", body: {...data, attachments: [{path: "/tmp/example"}]}, key: randomUUID()};
  const matched = await request("/capture", args);
  assert.equal(matched.status, 200);
  const receipt = await matched.json();
  assert.deepEqual(receipt, {created: false, id, revision: 1, cursor: "2"});
  await db.patch(id, randomUUID(), 1, {DOI: "10.5555/updated"});
  assert.deepEqual(await (await request("/capture", args)).json(), receipt);
  assert.equal((await db.get(id)).data.title, "Curated record");

  const calls = await Promise.all([request("/capture", {...args, key: randomUUID()}), request("/capture", {...args, key: randomUUID()})]);
  const records = await Promise.all(calls.map(result => result.json()));
  assert.deepEqual(calls.map(result => result.status).sort(), [200, 201]);
  assert.equal(records[0].id, records[1].id);
  assert.equal((await db.get(records[0].id)).data.attachments, undefined);
  await db.put(randomUUID(), randomUUID(), 0, {type: "article-journal", title: "Duplicate", DOI: doi});
  assert.equal((await request("/capture", {...args, key: randomUUID()})).status, 409);

  const arxivUrl = "https://arxiv.org/abs/hep-th/9901001";
  const earlier = randomUUID();
  await db.put(earlier, randomUUID(), 0, {type: "webpage", title: "Earlier URL-only capture", URL: arxivUrl});
  await db.put(randomUUID(), randomUUID(), 0, {type: "article-journal", title: "A journal article",
    URL: arxivUrl, DOI: "10.5555/published-journal-version"});
  const savedPreprint = await request("/capture", {token: capture.token, method: "POST",
    body: {type: "article", title: "A preprint", URL: arxivUrl, DOI: "10.48550/arxiv.hep-th/9901001"}});
  assert.equal(savedPreprint.status, 200);
  assert.equal((await savedPreprint.json()).id, earlier);
  assert.equal((await db.get(earlier)).data.title, "Earlier URL-only capture");

  const olderArticle = randomUUID(), articleUrl = "https://publisher.example/topics/measurements";
  await db.put(olderArticle, randomUUID(), 0, {type: "article-journal", title: "Curated measurements",
    URL: articleUrl + "#overview", publisher: "Verified press"});
  await db.put(randomUUID(), randomUUID(), 0, {type: "chapter", title: "Chapter at the same address", URL: articleUrl});
  const enriched = {token: capture.token, method: "POST", body: {type: "article-journal", title: "New publisher metadata",
    URL: articleUrl, DOI: "10.5555/measurements"}, key: randomUUID()};
  const recaptured = await request("/capture", enriched);
  assert.equal(recaptured.status, 200);
  const recaptureReceipt = await recaptured.json();
  assert.equal(recaptureReceipt.id, olderArticle);
  assert.equal(recaptureReceipt.created, false);
  assert.deepEqual(await (await request("/capture", enriched)).json(), recaptureReceipt);
  assert.deepEqual((await db.get(olderArticle)).data, {id: olderArticle, type: "article-journal", title: "Curated measurements",
    URL: articleUrl + "#overview", publisher: "Verified press"});

  const doiRecord = randomUUID();
  await db.put(doiRecord, randomUUID(), 0, {...enriched.body, title: "Reference matched by DOI"});
  assert.equal((await (await request("/capture", {...enriched, key: randomUUID()})).json()).id, doiRecord);
  assert.deepEqual(await (await request("/capture", enriched)).json(), recaptureReceipt);
  await db.setTrash(doiRecord, randomUUID(), {baseRevision: 1, trashed: true});
  assert.equal((await request("/capture", {...enriched, key: randomUUID()})).status, 409);

  const editionUrl = "https://publisher.example/book";
  await db.put(randomUUID(), randomUUID(), 0, {type: "book", title: "Older edition", URL: editionUrl, ISBN: "9780306406157"});
  const otherEdition = {token: capture.token, method: "POST", body: {type: "book", title: "New edition", URL: editionUrl,
    DOI: "10.5555/edition2", ISBN: "9780804429573"}};
  const firstEditionReceipt = await request("/capture", otherEdition);
  assert.equal(firstEditionReceipt.status, 201);
  const anotherDoi = await request("/capture", {...otherEdition, body: {...otherEdition.body, DOI: "10.5555/edition3"}});
  assert.equal(anotherDoi.status, 201);
  assert.notEqual((await anotherDoi.json()).id, (await firstEditionReceipt.json()).id);

  const sharedUrl = "https://publisher.example/two-copies";
  for (const title of ["First copy", "Second copy"]) {
    await db.put(randomUUID(), randomUUID(), 0, {type: "article-journal", title, URL: sharedUrl});
  }
  assert.equal((await request("/capture", {...enriched, body: {...enriched.body, URL: sharedUrl, DOI: "10.5555/shared"},
    key: randomUUID()})).status, 409);
  await db.members.revoke(capture.id);
  assert.equal((await request("/capture", {...args, key: randomUUID()})).status, 401);
});

test("DOI recapture reuses a compatible earlier reference when the URL and title match", async t => {
  const library = await openLibrary(process.env.DATABASE_URL, randomUUID());
  t.after(() => library.close());
  const capture = (data, key = randomUUID()) => library.capture(key, data);
  const save = async data => (await library.put(randomUUID(), randomUUID(), 0, data)).id;
  const filmPage = "https://publisher.example/film/survey";
  const earlier = await capture({type: "webpage", title: "Estuary Survey", URL: filmPage + "#credits"});
  await library.patch(earlier.id, randomUUID(), 1, {publisher: "Curated publisher"});
  const before = await library.get(earlier.id);
  const film = {type: "motion_picture", title: "ESTUARY SURVEY", URL: filmPage, DOI: "10.5555/survey-film",
    director: [{literal: "Amina Bell"}]};
  const key = randomUUID(), repeated = await capture(film, key);
  assert.deepEqual([repeated.id, repeated.revision, repeated.created], [earlier.id, 2, false]);
  assert.deepEqual(await capture(film, key), repeated);
  assert.deepEqual(await library.get(earlier.id), before);
  assert.equal((await capture({...film, title: "A new work", DOI: "10.5555/another-film"})).created, true);

  const paper = {title: "Measurements of the estuary", URL: "https://publisher.example/measurements"};
  const article = await save({...paper, type: "article"});
  assert.equal((await capture({...paper, type: "article-journal", DOI: "10.5555/journal"})).id, article);
  const document = {title: "Coastal hearings", URL: "https://publisher.example/hearings", type: "hearing"};
  const specialized = await save(document);
  assert.equal((await capture({...document, type: "webpage", DOI: "10.5555/hearings"})).id, specialized);
  assert.equal((await capture({...document, type: "legal_case", DOI: "10.5555/case"})).created, true);

  const historical = {title: "Motion archive", URL: "https://publisher.example/archived"};
  const archived = await save({...historical, type: "document"});
  const kept = await save({type: "motion_picture", title: "Reviewed motion archive"});
  await library.markDuplicate(archived, randomUUID(), {baseRevision: 1, target: kept, targetRevision: 1});
  const archivedCapture = {...historical, type: "motion_picture", DOI: "10.5555/archived-film"};
  assert.equal((await capture(archivedCapture)).id, kept);
  await library.patch(kept, randomUUID(), 1, {DOI: "10.5555/another-movie"});
  await assert.rejects(capture(archivedCapture), /DOI or ISBN conflicts/);
  const activeDoi = await save({...archivedCapture, URL: "https://publisher.example/new-location"});
  assert.equal((await capture(archivedCapture)).id, activeDoi);

  const ambiguous = {title: "Shared heading", URL: "https://publisher.example/shared-heading", type: "webpage"};
  await save(ambiguous);
  await save({...ambiguous, type: "document"});
  await assert.rejects(capture({...ambiguous, type: "motion_picture", DOI: "10.5555/ambiguous-film"}), /Multiple references/);

  const edition = {title: "The survey book", URL: "https://publisher.example/survey-book"};
  await save({...edition, type: "webpage", ISBN: "9780306406157"});
  const differentIsbn = await capture({...edition, type: "book", DOI: "10.5555/edition-2", ISBN: "9780804429573"});
  assert.equal(differentIsbn.created, true);
});

test("saving a discovery records provenance without refetching or replacing edited metadata", async t => {
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  let context = libraryContext(db, scope, tokenDigest(token), tmpdir());
  const reader = await db.members.issue({name: "Catalogue reader", role: "reader"});
  const capture = await db.members.issue({name: "Browser capture", role: "capture"});
  await db.put(id, randomUUID(), 0, {title: "Curated atlas", type: "book", DOI: doi.toUpperCase(), publisher: "Local press"});
  let lookups = 0;
  const discover = crossrefCatalog({enabled: true, fetcher: async () => {
    lookups++;
    return Response.json({message: work});
  }});
  const server = apiServer(library => library === scope ? context : null, {ready: db.ready, provider: null, discover});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}`;
  const lookup = await fetch(base + "/discovery?doi=" + encodeURIComponent(doi), {headers: {authorization: "Bearer " + reader.token}});
  assert.equal(lookup.status, 200);
  const {results: [candidate]} = await lookup.json();
  const key = randomUUID();
  const save = (body, requestId = randomUUID(), credential = token) => fetch(base + "/discovery/save", {method: "POST",
    headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": requestId}, body: JSON.stringify(body)});
  assert.equal((await save(candidate, key, reader.token)).status, 403);
  assert.equal((await save(candidate, key, capture.token)).status, 403);
  assert.equal((await save({...candidate, data: {...candidate.data, title: "Unverified"}}, key)).status, 400);
  const expired = offerDiscoveryResults({results: [candidate]}, scope, context.signDiscoveryOffer, Date.now() - 3601000).results[0];
  assert.equal((await save(expired, key)).status, 410);
  const response = await save(candidate, key);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.deepEqual({id: receipt.id, revision: receipt.revision, created: receipt.created}, {id, revision: 2, created: false});
  assert.deepEqual(await (await save(expired, key)).json(), receipt);
  const repeated = await (await save(candidate)).json();
  assert.equal(repeated.revision, receipt.revision);
  assert.equal(lookups, 1);
  const evidence = {doi, sources: [candidate.evidence]};
  const saved = await db.get(id);
  assert.deepEqual(saved.data, {id, title: "Curated atlas", type: "book", DOI: doi.toUpperCase(), publisher: "Local press", catalogueEvidence: evidence});
  await assert.rejects(db.patch(id, randomUUID(), 2, {catalogueEvidence: null}), {status: 400});
  await db.put(id, randomUUID(), 2, {title: "Updated atlas", type: "book", DOI: doi});
  assert.deepEqual((await db.get(id)).data.catalogueEvidence, evidence);

  const retained = randomUUID(), current = {title: "Retained atlas", type: "book", DOI: "10.5555/retained-atlas"};
  await db.put(retained, randomUUID(), 0, current);
  await db.markDuplicate(id, randomUUID(), {baseRevision: 3, target: retained, targetRevision: 1});
  const conflict = await save(candidate);
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /different DOI/);
  assert.deepEqual((await db.get(retained)).data, {...current, id: retained});
  assert.deepEqual(await (await save(expired, key)).json(), receipt);

  const withoutDoi = {title: current.title, type: current.type};
  await db.put(retained, randomUUID(), 1, withoutDoi);
  const redirected = await save(candidate);
  assert.equal(redirected.status, 200);
  assert.equal((await redirected.json()).id, retained);
  assert.deepEqual((await db.get(retained)).data, {...withoutDoi, id: retained, catalogueEvidence: evidence});

  const newOwner = randomUUID();
  context = libraryContext(db, scope, tokenDigest(newOwner), tmpdir());
  assert.equal((await save(expired, key, newOwner)).status, 400);
  const recover = (requestId, credential = newOwner) => fetch(base + "/receipts/" + requestId,
    {headers: {authorization: "Bearer " + credential}});
  const atRotation = await db.changeCursor();
  assert.deepEqual(await (await recover(key)).json(), receipt);
  assert.equal((await recover(key, token)).status, 401);
  assert.equal((await recover(key, reader.token)).status, 403);
  assert.equal((await recover(key, capture.token)).status, 404);
  assert.equal((await recover(randomUUID())).status, 404);
  assert.equal((await recover("invalid")).status, 400);
  assert.equal(await db.changeCursor(), atRotation);
});

test("live Crossref resolves a known DOI when enabled for integration testing", {
  skip: process.env.METIS_TEST_LIVE_CROSSREF !== "1" && "Requires network access"
}, async () => {
  const discover = crossrefCatalog({enabled: true});
  const {results} = await discover(new URLSearchParams({doi: "10.1038/nature12373"}));
  assert.equal(results[0].data.DOI, "10.1038/nature12373");
  assert.match(results[0].data.title, /thermometry/i);
});

test("discovery jobs retry invalid plans and save candidates with catalogue provenance", {
  timeout: 20000
}, async t => {
  const question = "Which studies validate the field measurements?";
  const terms = ["field measurement validation", "field survey reliability", "instrument calibration"];
  let plan = {queries: ["", "placeholder"], results: [{DOI: "10.5555/fabricated"}]};
  const planned = [];
  const inference = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    planned.push(input.messages[0].content);
    assert.deepEqual(JSON.parse(input.messages[1].content), {question});
    res.end(JSON.stringify({model: "discovery-fixture", choices: [{message: {content: JSON.stringify(plan)}}]}));
  });
  inference.listen(0, "127.0.0.1");
  await once(inference, "listening");
  const provider = {url: new URL("http://127.0.0.1:" + inference.address().port), model: "fixture"};
  const queried = [];
  const crossref = crossrefCatalog({enabled: true, fetcher: async (url, {signal}) => {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(url.origin, "https://api.crossref.org");
    assert.ok(url.searchParams.get("filter").split(",").includes("type:journal-article"));
    const query = url.searchParams.get("query.bibliographic");
    queried.push(query);
    if (query === terms[2]) return new Response(null, {status: 503});
    const onlyOnce = {...work, DOI: "10.5555/distinct", title: ["Single-query article"]};
    const supplement = {...work, DOI: "10.5555/supplement", type: "component"};
    const items = query === terms[0] ? [supplement, onlyOnce, work] : [work];
    return Response.json({message: {items}});
  }});
  const datasetDoi = "10.5281/zenodo.55555";
  const dataciteQueries = [];
  const datacite = dataciteCatalog({enabled: true, fetcher: async (url, {signal}) => {
    assert.ok(signal instanceof AbortSignal);
    const query = url.searchParams.get("query");
    dataciteQueries.push(query);
    if (query !== '"field" "measurement" "validation"') return new Response(null, {status: 503});
    const attributes = {doi: datasetDoi, titles: [{title: "Field instrument dataset"}], types: {resourceTypeGeneral: "Dataset"}, version: "1.2"};
    return Response.json({data: [{id: datasetDoi, attributes}, {id: doi, attributes: {...attributes, doi}}]});
  }});
  const discover = discoveryCatalog({crossref, datacite});
  const scope = randomUUID(), token = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const editor = await library.members.issue({name: "Agent", role: "editor"});
  const key = randomUUID();
  const initial = apiServer(id => id === scope ? {
    library, authenticate: credential => library.members.authenticate(credential)
  } : null, {provider, discover, ready: async () => true});
  initial.listen(0, "127.0.0.1");
  await once(initial, "listening");
  const request = (server, endpoint, method = "GET", body, credential = editor.token, id = key) =>
    fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + endpoint, {
      method, body: JSON.stringify(body), headers: {authorization: "Bearer " + credential,
        "content-type": "application/json", "idempotency-key": id}
    });
  let server;
  t.after(async () => {
    if (initial.listening) await initial.shutdown();
    if (server?.listening) await server.shutdown();
    await library.close();
    await new Promise(resolve => inference.close(resolve));
  });
  const input = {mode: "discover", question};
  assert.equal((await request(initial, "/jobs", "POST", input)).status, 202);
  assert.equal(await library.jobs.claim({canDiscover: false}), null);
  assert.equal((await library.jobs.job(key)).state, "queued");
  await initial.shutdown();
  server = api(library, scope, token, undefined, provider, discover);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const wait = async state => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const job = await (await request(server, "/jobs/" + key)).json();
      if (job.state === state) return job;
      if (!["queued", "running"].includes(job.state)) assert.fail(JSON.stringify(job));
      await delay(50);
    }
    assert.fail("Discovery job did not finish");
  };
  assert.match((await wait("failed")).error, /invalid discovery queries/);
  assert.equal(planned.length, 2);
  assert.match(planned[1], /previous answer used invalid search terms/i);
  assert.deepEqual(queried, []);
  assert.deepEqual(dataciteQueries, []);
  const capabilities = await (await request(server, "/research/capabilities")).json();
  assert.ok(capabilities.modes.includes("discover"));
  assert.equal((await request(server, "/jobs", "POST", input, reader.token)).status, 403);
  assert.equal((await request(server, "/jobs", "POST", {...input, question: "  "})).status, 400);
  assert.equal((await request(server, "/jobs", "POST", {...input, sources: [{itemId: scope}]})).status, 400);
  assert.equal((await request(server, "/jobs", "POST", {...input, question: "Different question"})).status, 409);
  assert.equal((await request(server, "/jobs", "POST", {...input, sources: []})).status, 202);

  plan.queries = terms;
  assert.equal((await request(server, "/jobs/" + key + "/retry", "POST", {})).status, 200);
  const {attempts, result} = await wait("succeeded");
  assert.equal(attempts, 2);
  assert.equal(planned.length, 3);
  assert.deepEqual(queried, terms);
  assert.deepEqual(dataciteQueries, terms.map(term => term.split(" ").map(word => '"' + word + '"').join(" ")));
  assert.equal(result.model, "discovery-fixture");
  assert.equal(result.source, "combined");
  assert.deepEqual(result.searches, [
    {query: terms[0], state: "succeeded", returned: 3}, {query: terms[1], state: "succeeded", returned: 1, unavailable: ["datacite"]},
    {query: terms[2], state: "unavailable"}
  ]);
  assert.deepEqual(result.results.map(match => match.data.DOI), [doi, "10.5555/distinct", datasetDoi]);
  const [best, , dataset] = result.results;
  assert.deepEqual(best.queries, terms.slice(0, 2));
  assert.equal(best.evidence.url, "https://api.crossref.org/works/" + encodeURIComponent(doi));
  assert.deepEqual(best.sources.map(item => item.provider), ["Crossref", "DataCite"]);
  assert.equal((await (await request(server, "/items")).json()).items.length, 0);
  const captured = await request(server, "/discovery/save", "POST", best, editor.token, randomUUID());
  assert.equal(captured.status, 201);
  assert.deepEqual((await library.get((await captured.json()).id)).data.catalogueEvidence, {doi, sources: best.sources});
  const savedData = await request(server, "/discovery/save", "POST", dataset, editor.token, randomUUID());
  assert.equal(savedData.status, 201);
  assert.equal(dataset.evidence.provider, "DataCite");
  const savedDataset = (await library.get((await savedData.json()).id)).data;
  assert.equal(savedDataset.version, "1.2");
  assert.deepEqual(savedDataset.catalogueEvidence, {doi: datasetDoi, sources: [dataset.evidence]});
});

test("live model discovery returns independently retrievable Crossref metadata", {
  skip: (!process.env.METIS_TEST_LIVE_AI || process.env.METIS_TEST_LIVE_CROSSREF !== "1") &&
    "Requires a configured model and live Crossref access",
  timeout: 150000
}, async t => {
  const scope = randomUUID();
  const library = process.env.DATABASE_URL ? await openLibrary(process.env.DATABASE_URL, scope) : null;
  const catalog = crossrefCatalog({enabled: true, requestSlot: library?.crossrefRequestSlot});
  const provider = researchProvider();
  const question = "What papers measure temperature inside living cells with nitrogen-vacancy centers in nanodiamonds?";
  const signal = AbortSignal.timeout(140000);
  let result, request;
  if (library) {
    const root = await mkdtemp(join(tmpdir(), "metis-live-discovery-"));
    const server = api(library, scope, randomUUID(), root, provider, catalog);
    t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const agent = await library.members.issue({name: "Discovery agent", role: "editor"});
    const base = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}`;
    request = (path, body, key = randomUUID()) => fetch(base + path, {signal, method: body ? "POST" : "GET",
      body: JSON.stringify(body), headers: {authorization: "Bearer " + agent.token, "content-type": "application/json", "idempotency-key": key}});
    const submitted = await request("/jobs", {mode: "discover", question});
    assert.equal(submitted.status, 202, await submitted.clone().text());
    const {id} = await submitted.json();
    let job;
    do {
      const status = await request("/jobs/" + id);
      assert.equal(status.status, 200);
      job = await status.json();
      if (!["queued", "running"].includes(job.state)) break;
      await delay(250, undefined, {signal});
    } while (!signal.aborted);
    assert.equal(job.state, "succeeded", job.error);
    result = job.result;
  } else {
    result = await runDiscovery(question, catalog, provider, signal);
  }
  assert.ok(result.searches.some(search => search.state === "succeeded"));
  assert.ok(result.results.length > 0);
  const match = result.results.find(({data}) => data.type !== "webpage" &&
    /nanodiamond/i.test(data.title) && /thermometry|temperature|thermal/i.test(data.title));
  assert.ok(match, "Expected temperature-related research among the discovered records. " +
    JSON.stringify({searches: result.searches, titles: result.results.map(({data}) => data.title)}));
  const {results: [record]} = await catalog(new URLSearchParams({doi: match.data.DOI}), {signal});
  assert.equal(record?.data.title, match.data.title);
  assert.equal(record.evidence.url, match.evidence.url);
  if (request) {
    assert.deepEqual((await (await request("/items")).json()).items, []);
    const key = randomUUID();
    const saved = await request("/discovery/save", match, key);
    assert.equal(saved.status, 201, await saved.clone().text());
    const receipt = await saved.json();
    assert.deepEqual(await (await request("/discovery/save", match, key)).json(), receipt);
    const {data} = await (await request("/items/" + receipt.id)).json();
    assert.equal(data.title, match.data.title);
    assert.deepEqual(data.catalogueEvidence, {doi: match.data.DOI, sources: [match.evidence]});
  }
  t.diagnostic(JSON.stringify({searches: result.searches, doi: match.data.DOI, title: match.data.title}));
});

test("browser PDF upload is confined to the submitter's capture receipt and validates bytes", {timeout: 15000}, async t => {
  const library = randomUUID(), ownerToken = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-capture-pdf-"));
  const db = await openLibrary(process.env.DATABASE_URL, library);
  const capturer = await db.members.issue({name: "Publisher browser", role: "capture"});
  const other = await db.members.issue({name: "Other browser", role: "capture"});
  const server = api(db, library, ownerToken, root, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); await rm(root, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + library;
  const auth = (token, id) => ({authorization: "Bearer " + token, "idempotency-key": id});
  const pdf = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const metadata = {title: "Publisher title", type: "article-journal", DOI: doi};
  const original = randomUUID(), captureId = randomUUID(), itemId = randomUUID();
  await db.put(itemId, original, 0, {...metadata, title: "Curated title"});
  async function capture(token, id) {
    return fetch(base + "/capture", {method: "POST", body: JSON.stringify(metadata),
      headers: {...auth(token, id), "content-type": "application/json"}});
  }
  const recorded = await (await capture(capturer.token, captureId)).json();
  assert.equal(recorded.id, itemId);
  assert.equal(recorded.created, false);
  assert.equal((await capture(other.token, captureId)).status, 409);
  await db.patch(itemId, randomUUID(), 1, {title: "Changed while capturing"});
  const sha256 = digest(pdf), uploadKey = randomUUID();
  function upload({token = capturer.token, id = captureId, key = uploadKey, bytes = pdf, sha = digest(bytes)} = {}) {
    return fetch(base + "/capture/" + id + "/pdf/" + sha, {method: "PUT", body: bytes,
      headers: {...auth(token, key), "content-type": "application/pdf", "x-metis-filename": encodeURIComponent("Résumé.pdf")}});
  }
  assert.equal((await upload({token: other.token})).status, 404);
  assert.equal((await upload({id: original, token: ownerToken})).status, 404);
  assert.equal((await upload({sha: "12".repeat(32)})).status, 422);
  const html = Buffer.from("<html>Publisher sign-in</html>");
  assert.equal((await upload({bytes: html})).status, 422);
  assert.equal((await db.get(itemId)).data.attachments, undefined);
  const committed = await upload();
  assert.equal(committed.status, 201);
  const first = await committed.json();
  assert.equal(first.attached, true);
  assert.equal(first.revision, 3);
  assert.deepEqual(await (await upload()).json(), first);
  const repeated = await upload({key: randomUUID()});
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).attached, false);
  const item = await db.get(itemId);
  assert.equal(item.revision, 3);
  assert.equal(item.data.title, "Changed while capturing");
  assert.deepEqual(item.data.attachments, [{sha256, name: "Résumé.pdf", size: pdf.length, contentType: "application/pdf", source: "browser-capture"}]);
  const fetched = await fetch(base + "/blobs/" + sha256, {headers: auth(ownerToken, randomUUID())});
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), pdf);
  assert.equal((await fetch(base + "/blobs/" + sha256, {headers: auth(capturer.token, randomUUID())})).status, 403);

  const secondVersion = Buffer.concat([pdf, Buffer.from("\n% Second version\n")]);
  const concurrent = await Promise.all([
    upload({key: randomUUID(), bytes: secondVersion}),
    upload({key: randomUUID(), bytes: secondVersion})
  ]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 201]);
  const revised = await db.get(itemId);
  assert.equal(revised.revision, 4);
  assert.deepEqual(revised.data.attachments.map(file => file.sha256), [sha256, digest(secondVersion)]);

  const later = Buffer.concat([pdf, Buffer.from("\n% Third version\n")]);
  const entered = Promise.withResolvers();
  const originalCheck = db.checkCapture;
  db.checkCapture = async (...args) => {
    const result = await originalCheck(...args);
    entered.resolve();
    return result;
  };
  const stream = httpRequest(base + "/capture/" + captureId + "/pdf/" + digest(later), {method: "PUT",
    headers: {...auth(capturer.token, randomUUID()), "content-type": "application/pdf", "content-length": later.length}});
  const replied = once(stream, "response");
  stream.write(later.subarray(0, 512));
  await entered.promise;
  await db.members.revoke(capturer.id);
  stream.end(later.subarray(512));
  const [denied] = await replied;
  assert.equal(denied.statusCode, 403);
  denied.resume();
  assert.equal((await db.get(itemId)).data.attachments.length, 2);
  assert.equal((await fetch(base + "/blobs/" + digest(later), {headers: auth(ownerToken, randomUUID())})).status, 404);
});

test("a capture PDF follows the retained reference at commit and keeps its original upload receipt", {timeout: 15000}, async t => {
  const [scope, owner, captureId, retained, successor] = Array.from({length: 5}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-capture-retained-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const capturer = await library.members.issue({name: "Capture", role: "capture"});
  const other = await library.members.issue({name: "Another capture credential", role: "capture"});
  const server = api(library, scope, owner, root, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const saved = await fetch(base + "/capture", {method: "POST", headers: {
    authorization: "Bearer " + capturer.token, "content-type": "application/json", "idempotency-key": captureId
  }, body: JSON.stringify({title: "Captured source", type: "article-journal", DOI: doi})});
  assert.equal(saved.status, 201);
  const {id: original} = await saved.json();
  await library.put(retained, randomUUID(), 0, {type: "article-journal", title: "Retained source"});
  await library.put(successor, randomUUID(), 0, {type: "article-journal", title: "Final retained source"});
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const path = bytes => base + "/capture/" + captureId + "/pdf/" + digest(bytes);
  const key = randomUUID();
  const headers = (token, requestId) => ({
    authorization: "Bearer " + token, "idempotency-key": requestId, "content-type": "application/pdf",
    "x-metis-filename": "Capture.pdf"
  });
  const upload = (bytes, requestId = key, token = capturer.token) => fetch(path(bytes),
    {method: "PUT", body: bytes, headers: headers(token, requestId)});
  assert.equal((await upload(pdf, key, other.token)).status, 404);

  const preflight = Promise.withResolvers();
  const checkCapture = library.checkCapture;
  library.checkCapture = async (...args) => {
    const result = await checkCapture(...args);
    preflight.resolve();
    return result;
  };
  const request = httpRequest(path(pdf), {method: "PUT", headers: {...headers(capturer.token, key), "content-length": pdf.length}});
  const answered = once(request, "response");
  answered.catch(() => {});
  request.write(pdf.subarray(0, 512));
  try {
    await preflight.promise;
    await library.markDuplicate(original, randomUUID(), {baseRevision: 1, target: retained, targetRevision: 1});
  } finally { request.end(pdf.subarray(512)); }
  const [response] = await answered;
  const receipt = JSON.parse(Buffer.concat(await Array.fromAsync(response)));
  assert.equal(response.statusCode, 201, JSON.stringify(receipt));
  assert.deepEqual(receipt, {id: original, revision: 2, sha256: digest(pdf), attached: true, cursor: receipt.cursor,
    attachmentItem: retained});
  assert.equal((await library.get(original)).data.attachments, undefined);
  assert.equal((await library.get(retained)).data.attachments[0].sha256, digest(pdf));
  const change = (await library.changes("0")).find(change => change.cursor === receipt.cursor);
  assert.equal(change.id, retained);

  await library.markDuplicate(retained, randomUUID(), {baseRevision: 2, target: successor, targetRevision: 1});
  assert.deepEqual(await (await upload(pdf)).json(), receipt);
  assert.equal((await library.get(successor)).data.attachments, undefined);
  const later = Buffer.concat([pdf, Buffer.from("\n% New capture version\n")]);
  const attached = await upload(later, randomUUID());
  assert.equal(attached.status, 201);
  const latest = await attached.json();
  assert.equal(latest.id, original);
  assert.equal(latest.attachmentItem, successor);
  assert.deepEqual((await library.get(successor)).data.attachments.map(file => file.sha256), [digest(later)]);
  await library.setTrash(successor, randomUUID(), {baseRevision: latest.revision, trashed: true});
  assert.equal((await upload(later, randomUUID())).status, 409);
});

test("a capture PDF confirms a transferred reference while preserving independent or edited captures", async t => {
  const [scope, owner, retained, competing] = Array.from({length: 4}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-capture-transfer-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const capturer = await library.members.issue({name: "Capture", role: "capture"});
  const server = api(library, scope, owner, root, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  const base = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}`;
  const type = "article-journal";
  const firstDoi = "10.5555/transferred-original", changedDoi = "10.5555/transferred-edited";
  const differentDoi = "10.5555/transferred-different", sharedDoi = "10.5555/transferred-ambiguous";
  const competingDoi = "10.5555/transferred-concurrent", earlierUrl = "https://publisher.example/earlier";
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  async function importReference(id, title, previousDois, url) {
    const aliasIdentifiers = previousDois.map(DOI => ({id: randomUUID(), kind: "doi", value: digest(DOI)}));
    if (url) aliasIdentifiers.push({id: randomUUID(), kind: "url", value: digest(url), type});
    await library.importReferencePackage(randomUUID(), digest(id), {id, title, type, DOI: "10.5555/retained-" + id}, [], undefined,
      {aliases: aliasIdentifiers.map(({id}) => id), aliasIdentifiers});
  }
  await importReference(retained, "Transferred record", [firstDoi, changedDoi, differentDoi, sharedDoi, competingDoi], earlierUrl);
  await importReference(competing, "Separately transferred record", [sharedDoi]);
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const anotherPdf = Buffer.concat([pdf, Buffer.from("\n% Different PDF bytes\n")]);
  const sha256 = digest(pdf);
  function upload(path, bytes, token, key = randomUUID()) {
    return fetch(base + path + "/pdf/" + digest(bytes), {method: "PUT", body: bytes,
      headers: {authorization: "Bearer " + token, "content-type": "application/pdf", "idempotency-key": key}});
  }
  assert.equal((await upload("/items/" + retained, pdf, owner)).status, 201);
  await library.patch(retained, randomUUID(), 2, {publisher: "Curated contributor"});
  const original = await library.get(retained);
  async function capture(identifiers, key = randomUUID()) {
    const response = await fetch(base + "/capture", {method: "POST", headers: {
      authorization: "Bearer " + capturer.token, "content-type": "application/json", "idempotency-key": key
    }, body: JSON.stringify({type, title: "Publisher copy", ...identifiers})});
    assert.ok(response.ok);
    return {key, ...(await response.json())};
  }
  const first = await capture({DOI: firstDoi});
  assert.equal(first.created, true);
  const uploadKey = randomUUID();
  const sendProof = () => upload("/capture/" + first.key, pdf, capturer.token, uploadKey);
  const confirmed = await sendProof();
  assert.equal(confirmed.status, 200);
  const receipt = await confirmed.json();
  assert.deepEqual(receipt, {id: first.id, revision: original.revision, cursor: receipt.cursor,
    attached: false, sha256, attachmentItem: retained});
  assert.deepEqual(await (await sendProof()).json(), receipt);
  assert.deepEqual(await capture({DOI: firstDoi}, first.key), first);
  assert.deepEqual(await library.get(retained), original);
  const archived = await library.get(first.id);
  assert.equal(archived.trashed, true);
  assert.equal(archived.duplicateOf, retained);
  assert.equal(archived.data.attachments, undefined);
  assert.deepEqual(await library.resolveReferenceLink(first.id, sha256), {id: retained, matchedBy: "duplicate", attachmentAvailable: true});
  const archivedChange = (await library.changes(first.cursor)).find(change => change.cursor === receipt.cursor);
  assert.deepEqual([archivedChange.id, archivedChange.revision, archivedChange.trashed, archivedChange.duplicateOf],
    [first.id, archived.revision, true, retained]);
  assert.equal((await capture({DOI: firstDoi})).id, retained);

  const website = await capture({URL: earlierUrl});
  const matchedUrl = await upload("/capture/" + website.key, pdf, capturer.token);
  assert.equal(matchedUrl.status, 200);
  assert.equal((await matchedUrl.json()).attachmentItem, retained);
  assert.equal((await library.get(website.id)).duplicateOf, retained);

  for (const [DOI, bytes] of [[changedDoi, pdf], [differentDoi, anotherPdf], [sharedDoi, pdf], [competingDoi, pdf]]) {
    const copy = await capture({DOI});
    if (DOI === changedDoi) await library.appendNote(copy.id, randomUUID(), "A collaborator worked on this capture.");
    if (DOI === competingDoi) await library.put(randomUUID(), randomUUID(), 0, {type, title: "New direct match", DOI});
    const result = await upload("/capture/" + copy.key, bytes, capturer.token);
    assert.equal(result.status, 201);
    assert.equal((await result.json()).id, copy.id);
    const saved = await library.get(copy.id);
    assert.equal(saved.duplicateOf, undefined);
    assert.equal(saved.data.attachments[0].sha256, digest(bytes));
  }
});

test("the same publisher PDF reconnects an enriched capture to a renamed earlier reference", async t => {
  const [scope, owner, receivingScope, receivingOwner] = Array.from({length: 4}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-capture-enrichment-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const receiving = await openLibrary(process.env.DATABASE_URL, receivingScope);
  const capturer = await library.members.issue({name: "Capture", role: "capture"});
  const contexts = new Map([[scope, libraryContext(library, scope, tokenDigest(owner), root)],
    [receivingScope, libraryContext(receiving, receivingScope, tokenDigest(receivingOwner), root)]]);
  const server = apiServer(id => contexts.get(id) ?? null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await Promise.all([library.close(), receiving.close()]);
    await rm(root, {recursive: true, force: true}); });
  const origin = `http://127.0.0.1:${server.address().port}/v1/libraries/`, base = origin + scope;
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const sha256 = digest(pdf);
  const send = (path, body, token, key = randomUUID(), endpoint = base) => fetch(endpoint + path, {method: Buffer.isBuffer(body) ? "PUT" : "POST",
    headers: {authorization: "Bearer " + token, "idempotency-key": key,
      "content-type": Buffer.isBuffer(body) ? "application/pdf" : "application/json"},
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body)});

  async function earlier(URL, identifiers = {}) {
    const id = randomUUID();
    await library.put(id, randomUUID(), 0, {type: "webpage", title: "Curated clipping", URL, ...identifiers});
    assert.equal((await send("/items/" + id + "/pdf/" + sha256, pdf, owner)).status, 201);
    return library.get(id);
  }
  async function recapture(URL, DOI, fields = {}) {
    const key = randomUUID();
    const response = await send("/capture", {type: "article-journal", title: "Enriched publication", URL, DOI, ...fields}, capturer.token, key);
    assert.equal(response.status, 201);
    return {key, ...(await response.json())};
  }
  const page = "https://publisher.example/renamed";
  const kept = await earlier(page);
  const enriched = await recapture(page, "10.5555/same-bytes");
  const key = randomUUID();
  const confirm = () => send("/capture/" + enriched.key + "/pdf/" + sha256, pdf, capturer.token, key);
  const matched = await confirm();
  assert.equal(matched.status, 200, await matched.clone().text());
  const receipt = await matched.json();
  assert.deepEqual([receipt.id, receipt.attachmentItem, receipt.attached], [enriched.id, kept.id, false]);
  assert.deepEqual(await (await confirm()).json(), receipt);
  assert.deepEqual(await library.get(kept.id), kept);
  assert.deepEqual(await library.resolveReferenceLink(enriched.id, sha256),
    {id: kept.id, matchedBy: "duplicate", attachmentAvailable: true});
  const byDoi = await send("/capture", {type: "article-journal", title: "Enriched publication", DOI: "10.5555/same-bytes"}, capturer.token);
  assert.equal(byDoi.status, 200);
  assert.equal((await byDoi.json()).id, kept.id);

  const exported = await fetch(base + "/items/" + kept.id + "/package", {headers: {authorization: "Bearer " + owner}});
  assert.equal(exported.status, 200);
  const imported = await fetch(origin + receivingScope + "/reference-packages", {method: "POST", body: await exported.arrayBuffer(),
    headers: {authorization: "Bearer " + receivingOwner, "content-type": "application/zip", "idempotency-key": randomUUID()}});
  assert.equal(imported.status, 201, await imported.clone().text());
  assert.deepEqual(await receiving.resolveReferenceLink(enriched.id, sha256),
    {id: kept.id, matchedBy: "alias", attachmentAvailable: true});
  const transferredByDoi = await receiving.resolveReferenceLink(randomUUID(), sha256, null, {doi: "10.5555/same-bytes"});
  assert.deepEqual(transferredByDoi, {id: kept.id, matchedBy: "alias", attachmentAvailable: true});
  const receivingCapture = await receiving.members.issue({name: "Receiving capture", role: "capture"});
  const receivingKey = randomUUID(), receivingBase = origin + receivingScope;
  const receivedCapture = await send("/capture", {type: "article-journal", title: "Enriched publication", DOI: "10.5555/same-bytes"},
    receivingCapture.token, receivingKey, receivingBase);
  assert.equal(receivedCapture.status, 201);
  const receivedId = (await receivedCapture.json()).id;
  const receivedUpload = await send("/capture/" + receivingKey + "/pdf/" + sha256, pdf, receivingCapture.token, randomUUID(), receivingBase);
  assert.equal(receivedUpload.status, 200, await receivedUpload.clone().text());
  assert.equal((await receivedUpload.json()).attachmentItem, kept.id);
  assert.equal((await receiving.get(receivedId)).duplicateOf, kept.id);
  assert.deepEqual((await receiving.get(kept.id)).data.attachments.map(file => file.sha256), [sha256]);

  const otherPdf = Buffer.concat([pdf, Buffer.from("\n% Different PDF bytes\n")]);
  for (const [name, bytes, identifiers] of [["different-pdf", otherPdf, {}], ["different-doi", pdf, {DOI: "10.5555/existing-page"}],
    ["different-isbn", pdf, {ISBN: "9780306406157"}], ["edited-capture", pdf, {}], ["competing-match", pdf, {}],
    ["reviewed-match", pdf, {}], ["ambiguous-url", pdf, {}]]) {
    const URL = page + "/" + name;
    await earlier(URL, identifiers);
    if (name === "ambiguous-url") await earlier(URL);
    const currentDoi = "10.5555/" + name;
    const copy = await recapture(URL, currentDoi, name === "different-isbn" ? {type: "book", ISBN: "9780804429573"} : {});
    if (name === "edited-capture") await library.appendNote(copy.id, randomUUID(), "A reference editor reviewed this item.");
    if (name === "competing-match") await library.put(randomUUID(), randomUUID(), 0,
      {type: "article-journal", title: "Independent DOI match", DOI: currentDoi});
    if (name === "reviewed-match") {
      const [historical, retained] = Array.from({length: 2}, randomUUID);
      await library.put(historical, randomUUID(), 0, {type: "article-journal", title: "Historical DOI match", DOI: currentDoi});
      await library.put(retained, randomUUID(), 0, {type: "article-journal", title: "Independently reviewed reference"});
      await library.markDuplicate(historical, randomUUID(), {baseRevision: 1, target: retained, targetRevision: 1});
    }
    const saved = await send("/capture/" + copy.key + "/pdf/" + digest(bytes), bytes, capturer.token);
    assert.equal(saved.status, 201, await saved.clone().text());
    assert.equal((await saved.json()).attachmentItem, undefined);
    assert.equal((await library.get(copy.id)).data.attachments[0].sha256, digest(bytes));
  }
});

test("new captures reuse the retained reference when matching historical DOI or URL metadata", async t => {
  const [scope, owner, first, second, retained] = Array.from({length: 5}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const capturer = await library.members.issue({name: "Capture", role: "capture"});
  const server = api(library, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const endpoint = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/capture";
  const capture = (body, key = randomUUID()) => fetch(endpoint, {method: "POST", body: JSON.stringify(body), headers: {
    authorization: "Bearer " + capturer.token, "idempotency-key": key, "content-type": "application/json"
  }});
  const save = (id, body) => library.put(id, randomUUID(), 0, body);
  const archive = (id, target) => library.markDuplicate(id, randomUUID(), {baseRevision: 1, target, targetRevision: 1});
  const metadata = {type: "article-journal", title: "Historical publisher title", DOI: "10.5555/historical-capture"};
  const curated = {...metadata, title: "Curated reference", DOI: "10.5555/current-capture"};
  await save(first, metadata);
  await save(second, {...metadata, title: "Duplicate copy"});
  await save(retained, curated);
  await archive(second, first);
  await archive(first, retained);

  const key = randomUUID();
  const recapture = await capture(metadata, key);
  assert.equal(recapture.status, 200, await recapture.clone().text());
  const receipt = await recapture.json();
  assert.deepEqual(receipt, {id: retained, revision: 1, created: false, cursor: receipt.cursor});
  assert.deepEqual((await library.get(retained)).data, {...curated, id: retained});

  const [otherArchive, otherRetained, exact] = Array.from({length: 3}, randomUUID);
  await save(otherArchive, metadata);
  await save(otherRetained, {type: "article-journal", title: "Another retained work"});
  await archive(otherArchive, otherRetained);
  const ambiguous = await capture(metadata);
  assert.equal(ambiguous.status, 409);
  assert.match((await ambiguous.json()).error, /Multiple retained references/);
  assert.deepEqual(await (await capture(metadata, key)).json(), receipt);

  await save(exact, {...metadata, title: "An active DOI match"});
  const active = await capture(metadata);
  assert.equal(active.status, 200);
  assert.equal((await active.json()).id, exact);

  const [earlierEdition, curatedEdition] = [randomUUID(), randomUUID()];
  const ISBN = "9780306406157";
  const book = {type: "book", title: "Earlier catalogue entry", URL: "https://publisher.example/capture-history", ISBN};
  await save(earlierEdition, book);
  await save(curatedEdition, {...book, title: "Curated edition", URL: book.URL + "/updated", ISBN: "0306406152"});
  await archive(earlierEdition, curatedEdition);
  const withDoi = {...book, DOI: "10.5555/capture-edition"};
  const fromUrl = await capture(withDoi);
  assert.equal(fromUrl.status, 200, await fromUrl.clone().text());
  assert.equal((await fromUrl.json()).id, curatedEdition);
  await library.patch(curatedEdition, randomUUID(), 1, {ISBN: "9780804429573"});
  assert.equal((await capture(withDoi)).status, 409);
  assert.equal((await capture(book)).status, 409);
  await library.patch(curatedEdition, randomUUID(), 2, {ISBN, DOI: "10.5555/conflicting-edition"});
  assert.equal((await capture(withDoi)).status, 409);
  const urlOnly = await capture(book);
  assert.equal(urlOnly.status, 200);
  assert.equal((await urlOnly.json()).id, curatedEdition);
  assert.equal((await capture({...book, type: "chapter"})).status, 409);
  await library.setTrash(curatedEdition, randomUUID(), {baseRevision: 3, trashed: true});
  const trashed = await capture(withDoi);
  assert.equal(trashed.status, 409);
  assert.match((await trashed.json()).error, /Restore the matching reference from Trash/);
});

test("capture checks every batch of archived matches before picking a retained reference", async t => {
  const [scope, retained, other] = Array.from({length: 3}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope), db = database(process.env.DATABASE_URL);
  t.after(() => Promise.all([library.close(), db.destroy()]));
  await library.put(retained, randomUUID(), 0, {title: "Retained", type: "book"});
  await library.put(other, randomUUID(), 0, {title: "Other retained reference", type: "book"});
  const metadata = {type: "book", title: "Older edition", DOI: "10.5555/paged-capture"};
  const [identifier] = identifiers(metadata);
  const rows = Array.from({length: 130}, (_, index) => {
    const id = "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
    return {library: scope, id, title: metadata.title, trashed: true, revision: 1,
      duplicate_of: index === 129 ? other : retained, payload: JSON.stringify({...metadata, id})};
  });
  await db.transaction(async tx => {
    await tx("metis_items").insert(rows);
    await tx("metis_item_identifiers").insert(rows.map(({id}) => ({library: scope, item: id, ...identifier})));
  });
  await assert.rejects(library.capture(randomUUID(), metadata), /Multiple retained references/);
  await db("metis_items").where({library: scope, id: rows.at(-1).id}).update({duplicate_of: retained});
  const matched = await library.capture(randomUUID(), metadata);
  assert.equal(matched.id, retained);
  assert.equal(matched.created, false);
});
