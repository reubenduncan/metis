import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {request as httpRequest} from "node:http";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WebSocket} from "ws";
import {once} from "node:events";
import {openLibrary} from "./library.mjs";
import {api} from "./server.mjs";
import {crossrefCatalog} from "./discovery.mjs";

const doi = "10.5555/metis.fixture";
const work = {DOI: doi, title: ["A research article"], type: "journal-article",
  author: [{given: "Ada", family: "Lovelace"}], "container-title": ["Example Journal"],
  issued: {"date-parts": [[2020, 2, 29]]}};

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
  await db.members.revoke(capture.id);
  assert.equal((await request("/capture", {...args, key: randomUUID()})).status, 401);
});

test("live Crossref resolves a known DOI when enabled for integration testing", {
  skip: process.env.METIS_TEST_LIVE_CROSSREF !== "1" && "Requires network access"
}, async () => {
  const discover = crossrefCatalog({enabled: true});
  const {results} = await discover(new URLSearchParams({doi: "10.1038/nature12373"}));
  assert.equal(results[0].data.DOI, "10.1038/nature12373");
  assert.match(results[0].data.title, /thermometry/i);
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
