import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {fileURLToPath} from "node:url";
import {arxivReference} from "../citations/arxiv-identifier.mjs";
import {arxivProvider} from "./arxiv.mjs";
import {libraryContext} from "./context.mjs";
import {database, databaseEpochMs} from "./database.mjs";
import {openHosted} from "./hosted.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

const preprint = "2201.04182";
const licenseUrl = "https://creativecommons.org/licenses/by/4.0/";
const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
const sha256 = createHash("sha256").update(pdf).digest("hex");

function page(version, license, id = preprint) {
  const other = version === 1 ? 2 : 1;
  return new Response(`<!doctype html><head>
    <meta name="citation_arxiv_id" content="${id}">
    <meta name="citation_pdf_url" content="https://arxiv.org/pdf/${preprint}"></head>
    <body><div class="submission-history"><strong>[v${version}]</strong>
    <strong><a href="/abs/${preprint}v${other}">[v${other}]</a></strong></div>
    <div class="abs-license"><a class="has_license" href="${license}"><img alt="License"></a></div></body>`,
  {headers: {"content-type": "text/html; charset=utf-8"}});
}

test("arXiv identifiers select a version from a saved URL or DOI and reject conflicting sources", () => {
  assert.deepEqual(arxivReference({URL: "https://arxiv.org/pdf/2201.04182v1.pdf?source=browser",
    DOI: "10.48550/arXiv.2201.04182"}), {id: preprint, version: 1});
  assert.deepEqual(arxivReference({DOI: "https://doi.org/10.48550/arXiv.math.GT/0309136v12"}),
    {id: "math/0309136", version: 12});
  assert.equal(arxivReference({DOI: "10.48550/arXiv.0001.00001", URL: "https://arxiv.org/abs/" + preprint}), null);
  assert.equal(arxivReference({URL: "https://not.arxiv.org/abs/" + preprint}), null);
  assert.equal(arxivReference({URL: "https://arxiv.org@not-arxiv.test/abs/" + preprint}), null);
});

test("arXiv import verifies a version's license, replays the receipt and transfers provenance with the PDF", {timeout: 25000}, async t => {
  const [scope, targetScope, owner, item, otherItem] = Array.from({length: 5}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-arxiv-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const target = await openLibrary(process.env.DATABASE_URL, targetScope);
  const client = new Client({name: "arxiv-test", version: "1"});
  let server;
  t.after(async () => {
    await client.close();
    await server?.shutdown();
    await Promise.all([library.close(), target.close()]);
    await rm(root, {recursive: true, force: true});
  });
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const targetContext = libraryContext(target, targetScope, tokenDigest(owner), root);
  const data = {title: "A versioned preprint", type: "article-journal", DOI: "10.48550/arXiv." + preprint,
    URL: "https://arxiv.org/abs/" + preprint + "v1"};
  await library.put(item, randomUUID(), 0, data);
  await library.put(otherItem, randomUUID(), 0, data);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Capture", role: "capture"});
  const calls = [];
  let restrict = false, onDownload, wrongArticle = false, invalidPdf = false;
  const arxiv = arxivProvider(work => work(() => {}), {email: "maintainer@example.test", fetcher: async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://arxiv.org");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["user-agent"], "Metis (maintainer@example.test)");
    calls.push(url.pathname);
    const version = Number(url.pathname.at(-1));
    if (url.pathname.startsWith("/abs/")) {
      if (version === 3) return page(3, "http://creativecommons.org/licenses/by-nc/4.0/");
      if (version === 4) return page(2, licenseUrl);
      return page(version, version === 2 ? "https://creativecommons.org/publicdomain/zero/1.0/" : licenseUrl,
        wrongArticle ? "0001.12345" : preprint);
    }
    assert.ok([1, 2].some(version => url.pathname === "/pdf/" + preprint + "v" + version));
    if (restrict) return new Response(null, {status: 429, headers: {"retry-after": "20"}});
    await onDownload?.();
    return new Response(invalidPdf ? "HTML pretending to be a PDF" : pdf, {headers: {"content-type": "application/pdf"}});
  }});
  const contexts = new Map([[scope, context], [targetScope, targetContext]]);
  server = apiServer(id => contexts.get(id), {ready: library.ready, arxiv, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = origin + "/v1/libraries/";
  const route = "/items/" + item + "/arxiv-pdf";
  const call = (path, {token = owner, method = "GET", key = randomUUID(), body, target = scope} = {}) => fetch(base + target + path, {
    method, body: JSON.stringify(body), headers: {authorization: "Bearer " + token, "idempotency-key": key, "content-type": "application/json"}
  });
  const post = (offer, key = randomUUID()) => ({method: "POST", key, body: {offer}});

  assert.equal((await call(route, {token: capture.token})).status, 403);
  assert.equal((await call(route + "?version=0")).status, 400);
  const preview = await (await call(route, {token: reader.token})).json();
  const {offer, ...edition} = preview;
  assert.deepEqual(edition, {versionedId: preprint + "v1", license: "CC BY 4.0", licenseUrl,
    articleUrl: "https://arxiv.org/abs/" + preprint + "v1"});
  assert.deepEqual(calls, ["/abs/" + preprint + "v1"]);
  assert.equal((await call(route, {...post(offer), token: reader.token})).status, 403);
  assert.equal((await call(route, post(offer + "x"))).status, 400);
  assert.equal((await call("/items/" + otherItem + "/arxiv-pdf", post(offer))).status, 400);
  assert.equal((await call(route, {...post(offer), target: targetScope})).status, 400);
  const restricted = await (await call(route + "?version=3")).json();
  assert.deepEqual(restricted, {versionedId: preprint + "v3", articleUrl: "https://arxiv.org/abs/" + preprint + "v3"});
  assert.equal((await call(route + "?version=4")).status, 409);
  wrongArticle = true;
  assert.equal((await call(route)).status, 409);
  wrongArticle = false;
  const expired = Buffer.from(JSON.stringify({library: scope, item, ...edition, expires: Date.now() - 60_000})).toString("base64url");
  const expiredProof = expired + "." + context.signArxivOffer(expired);
  assert.equal((await call(route, post(expiredProof))).status, 409);

  const command = post(offer);
  restrict = true;
  const limited = await call(route, command);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "20");
  restrict = false;
  invalidPdf = true;
  assert.equal((await call(route, command)).status, 422);
  invalidPdf = false;
  onDownload = () => library.patch(item, randomUUID(), 1, {URL: "", DOI: "10.48550/arXiv.0001.12345"});
  assert.equal((await call(route, command)).status, 409);
  assert.equal((await call("/blobs/" + sha256)).status, 404);
  await library.patch(item, randomUUID(), 2, {URL: data.URL, DOI: data.DOI});
  onDownload = null;

  await client.connect(new StdioClientTransport({command: process.execPath,
    args: [fileURLToPath(new URL("../agents/stdio.mjs", import.meta.url))],
    env: {METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: scope, METIS_TOKEN: owner}}));
  const found = await client.callTool({name: "find_arxiv_pdf", arguments: {itemId: item, version: 2}});
  assert.equal(found.structuredContent.versionedId, preprint + "v2");
  assert.equal(found.structuredContent.license, "CC0 1.0");
  const result = await client.callTool({name: "import_arxiv_pdf", arguments: {itemId: item, offer, idempotencyKey: command.key}});
  const receipt = result.structuredContent;
  assert.equal(receipt.attached, true);
  assert.equal(receipt.sha256, sha256);
  const sameBytes = await call(route, post(found.structuredContent.offer));
  assert.equal(sameBytes.status, 200);
  assert.equal((await sameBytes.json()).attached, false);
  const files = (await library.get(item)).data.attachments;
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].arxivVersions, [edition, {
    versionedId: preprint + "v2", license: "CC0 1.0", licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    articleUrl: "https://arxiv.org/abs/" + preprint + "v2"
  }]);
  assert.equal(files[0].source, "arxiv");
  const pack = await call("/items/" + item + "/package");
  assert.equal(pack.status, 200);
  const zip = await pack.arrayBuffer();
  const transfer = () => fetch(base + targetScope + "/reference-packages", {method: "POST", body: zip,
    headers: {authorization: "Bearer " + owner, "idempotency-key": randomUUID(), "content-type": "application/zip"}});
  const imported = await transfer();
  assert.equal(imported.status, 201);
  assert.deepEqual((await target.get(item)).data.attachments, files);
  assert.deepEqual(Buffer.from(await (await call("/blobs/" + sha256, {target: targetScope})).arrayBuffer()), pdf);
  const otherSource = {...files[0], source: "browser-capture"};
  delete otherSource.arxivVersions;
  await target.patch(item, randomUUID(), 1, {attachments: [otherSource]});
  const enriched = await transfer();
  assert.equal(enriched.status, 200);
  assert.equal((await enriched.json()).addedFiles, 0);
  assert.deepEqual((await target.get(item)).data.attachments, [{...otherSource, arxivVersions: files[0].arxivVersions}]);

  const externalCalls = calls.length;
  assert.equal((await call("/research/policy", {method: "PUT", body: {inference: "disabled", externalDiscovery: false, dailyRequests: null}})).status, 200);
  assert.deepEqual(await (await call(route, {...command, body: {offer: expiredProof}})).json(), receipt);
  assert.equal((await call(route, post(expiredProof))).status, 403);
  assert.equal((await call(route)).status, 403);
  assert.equal(calls.length, externalCalls);
});

test("hosted gateways pace arXiv requests through their shared placement database", {timeout: 20000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-arxiv-gate-"));
  const topology = join(root, "topology.json");
  await writeFile(topology, JSON.stringify({directoryEnv: "TEST_DB",
    shards: [{id: "east", region: "east", databaseEnv: "TEST_DB", blobRoot: root}]}));
  const db = database(process.env.DATABASE_URL);
  const [east, west] = await Promise.all([openHosted(topology, {TEST_DB: process.env.DATABASE_URL}),
    openHosted(topology, {TEST_DB: process.env.DATABASE_URL})]);
  const slot = () => db("metis_hosted_arxiv_requests").where({id: "arxiv"});
  t.after(async () => {
    try { await slot().update({lease: null, lease_until: 0, next_ms: 0}); }
    finally {
      await Promise.all([east.close(), west.close(), db.destroy()]);
      await rm(root, {recursive: true, force: true});
    }
  });
  await east.migrate();
  let begin, release;
  const entered = new Promise(resolve => { begin = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const first = east.arxivRequestSlot(async defer => {
    begin();
    await hold;
    defer(40);
  });
  await Promise.race([entered, first]);
  try {
    await assert.rejects(west.arxivRequestSlot(() => assert.fail("A second gateway acquired the lease")),
      error => error.status === 429 && error.details.retryAfter > 0 && error.details.retryAfter <= 15);
  } finally { release(); await first; }
  await assert.rejects(west.arxivRequestSlot(() => assert.fail("The upstream cooldown was ignored")),
    error => error.status === 429 && error.details.retryAfter >= 39);
  // Model a process that disappeared while holding the gate, then let SQL expire its lease.
  await slot().update({lease: randomUUID(), lease_until: db.raw("? - ?", [databaseEpochMs(db), 1]), next_ms: 0});
  assert.equal(await west.arxivRequestSlot(() => "recovered"), "recovered");
});
