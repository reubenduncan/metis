import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import http from "node:http";
import {setTimeout as sleep} from "node:timers/promises";
import {openLibrary} from "./library.mjs";
import {api} from "./server.mjs";
import {researchProvider} from "./research.mjs";
import {ocrSettings} from "./extract.mjs";

const mixedScan = new URL("../fixtures/mixed-scan.pdf", import.meta.url);
async function researchLibrary(t, provider, attachment = new URL("../../test/tests/data/test.pdf", import.meta.url)) {
  const scope = randomUUID(), token = randomUUID(), itemId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-research-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token, root, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); await rm(root, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  async function request(path, method = "GET", body, id = randomUUID()) {
    return fetch(base + path, {method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: {authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": id}});
  }
  const bytes = await readFile(attachment);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await request("/blobs/" + sha256, "PUT", bytes)).status, 200);
  assert.equal((await request("/items/" + itemId, "PUT", {baseRevision: 0,
    data: {type: "report", title: "Zotero overview", attachments: [{sha256}]}})).status, 200);
  const input = {mode: "summarise", sources: [{itemId, sha256}]};
  async function finish(id) {
    const deadline = Date.now() + 135000;
    while (Date.now() < deadline) {
      const job = await (await request("/jobs/" + id)).json();
      if (!["queued", "running"].includes(job.state)) return job;
      await sleep(100);
    }
    throw new Error("Job did not finish before the deadline");
  }
  return {request, input, finish, itemId, sha256, db};
}

test("AI policy requires opt-in before sending source text to a remote provider", () => {
  assert.equal(researchProvider({}), null);
  const env = {METIS_AI_URL: "https://provider.example/v1/chat/completions", METIS_AI_MODEL: "model"};
  assert.throws(() => researchProvider(env), /network policy/);
  assert.equal(researchProvider({...env, METIS_AI_ALLOW_REMOTE: "true"}).url.protocol, "https:");
  assert.throws(() => researchProvider({...env, METIS_AI_URL: "http://provider.example", METIS_AI_ALLOW_REMOTE: "true"}), /network policy/);
});

test("OCR uses explicitly installed language data", () => {
  assert.deepEqual(ocrSettings({}).languages, ["eng"]);
  assert.throws(() => ocrSettings({METIS_OCR_LANGUAGES: "fra"}), /absolute trained data directory/);
  assert.throws(() => ocrSettings({METIS_OCR_LANGUAGES: "../eng", METIS_OCR_DATA_DIR: tmpdir()}), /local OCR languages/);
});

test("local extraction works without a chat model and preserves native and scanned page provenance", {timeout: 20000}, async t => {
  const {request, input, finish, itemId, sha256, db} = await researchLibrary(t, null, mixedScan);
  const caps = await (await request("/research/capabilities")).json();
  assert.equal(caps.enabled, false);
  assert.deepEqual(caps.modes, ["extract"]);
  assert.deepEqual(caps.ocr.languages, ["eng"]);
  assert.equal((await request("/jobs", "POST", input)).status, 503);
  const queued = await db.jobs.submit(randomUUID(), input);
  const extractInput = {...input, mode: "extract"}, id = randomUUID();
  assert.equal((await request("/jobs", "POST", extractInput, id)).status, 202);
  assert.equal((await request("/jobs", "POST", extractInput, id)).status, 202);
  const job = await finish(id);
  assert.equal(job.state, "succeeded", job.error);
  const [source] = job.result.sources;
  assert.equal(source.itemId, itemId);
  assert.equal(source.sha256, sha256);
  assert.deepEqual(source.pages.map(({page, method}) => [page, method]), [[1, "pdf-text"], [2, "ocr"]]);
  assert.match(source.pages[0].text, /Native text appears on the first page/);
  assert.match(source.pages[1].text, /Scanned evidence confirms the archive opened in 1974/);
  assert.ok(source.pages[1].confidence > 60);
  assert.deepEqual(job.result.coverage[0], {itemId, sha256, totalPages: 2, examinedPages: 2, parsedPages: 2,
    truncatedPages: [], suppliedPassages: 0, ocrPages: [2], ocrSkippedPages: [], ocrFailedPages: [], unreadablePages: []});
  assert.equal((await db.jobs.job(queued.id)).state, "queued");
  const pageRange = {from: 2, to: 2};
  const pageInput = {...extractInput, sources: [{itemId, sha256, pageRange}]};
  assert.equal((await request("/jobs", "POST", pageInput, id)).status, 409);
  const pageJob = randomUUID();
  assert.equal((await request("/jobs", "POST", pageInput, pageJob)).status, 202);
  const specific = await finish(pageJob);
  assert.equal(specific.state, "succeeded", specific.error);
  assert.deepEqual(specific.result.sources[0].pages, [source.pages[1]]);
  assert.deepEqual(specific.result.coverage[0].pageRange, pageRange);
  assert.equal((await request("/jobs", "POST", {...extractInput, sources: [{itemId, sha256, pageRange: {from: 2, to: 1}}]})).status, 400);
  const outside = randomUUID();
  assert.equal((await request("/jobs", "POST", {...extractInput, sources: [{itemId, sha256, pageRange: {from: 3, to: 3}}]},
    outside)).status, 202);
  assert.match((await finish(outside)).error, /outside this document/);
});

test("research API verifies page quotes and allows a failed job to be retried", async t => {
  let inventQuote = true;
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const prompt = JSON.parse(Buffer.concat(chunks));
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const first = passages[0];
    const quote = inventQuote ? "The source does not say this." : first.text;
    const content = JSON.stringify({findings: [{claim: "Zotero helps organize research.", evidence: [{passage: first.id, quote}]}]});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "test-model"}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const {request, input, finish, sha256, db} = await researchLibrary(t, {url: new URL("http://127.0.0.1:" + provider.address().port), model: "test-model"});
  const id = randomUUID();
  assert.equal((await request("/jobs", "POST", input, id)).status, 202);
  assert.equal((await request("/jobs", "POST", input, id)).status, 202);
  assert.equal((await request("/jobs", "POST", {...input, mode: "find"}, id)).status, 409);
  assert.equal((await request("/jobs", "POST", {...input, sources: [{...input.sources[0], sha256: "0".repeat(64)}]})).status, 404);
  const failed = await finish(id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /quote does not match/);
  inventQuote = false;
  assert.equal((await request("/jobs/" + id + "/retry", "POST", {})).status, 200);
  const completed = await finish(id);
  assert.equal(completed.state, "succeeded", completed.error);
  const ref = completed.result.findings[0].evidence[0];
  assert.equal(ref.sha256, sha256);
  assert.equal(ref.page, 1);
  assert.match(ref.quote, /research sources/);
  assert.equal(completed.attempts, 2);
  const another = await db.jobs.submit(randomUUID(), input);
  await db.jobs.cancel(another.id);
  assert.equal((await db.jobs.job(another.id)).state, "cancelled");
});

test("model findings from a scanned page include OCR provenance and reject invented quotes", {timeout: 20000}, async t => {
  const expected = "the archive opened in 1974";
  let quote = "the archive opened in 1984";
  const provider = http.createServer(async (req, res) => {
    const input = JSON.parse(Buffer.concat(await req.toArray()));
    const {passages} = JSON.parse(input.messages.at(-1).content);
    const scan = passages.find(passage => passage.text.includes(expected));
    const content = JSON.stringify({findings: [{claim: "The archive opened in 1974.",
      evidence: [{passage: scan?.id, quote}]}]});
    res.end(JSON.stringify({choices: [{message: {content}}]}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const {request, input, finish, itemId, sha256} = await researchLibrary(t,
    {url: new URL("http://127.0.0.1:" + provider.address().port), model: "test-model"}, mixedScan);
  const id = randomUUID();
  assert.equal((await request("/jobs", "POST", input, id)).status, 202);
  assert.match((await finish(id)).error, /quote does not match/);
  quote = expected;
  assert.equal((await request("/jobs/" + id + "/retry", "POST", {})).status, 200);
  const job = await finish(id);
  assert.equal(job.state, "succeeded", job.error);
  const [evidence] = job.result.findings[0].evidence;
  assert.deepEqual(evidence, {itemId, sha256, page: 2, method: "ocr", quote, start: 26, end: 26 + quote.length});
  assert.deepEqual(job.result.coverage[0].ocrPages, [2]);
});

test("configured live model summarises a PDF with verified evidence", {
  skip: !process.env.METIS_TEST_LIVE_AI && "Requires a configured local inference server"
}, async t => {
  const scan = process.env.METIS_TEST_LIVE_AI_OCR === "1";
  const {request, input, finish, sha256} = await researchLibrary(t, researchProvider(), scan ? mixedScan : undefined);
  if (scan) {
    input.sources[0].pageRange = {from: 2, to: 2};
    input.question = "When did the archive open? Quote the exact words from the page as evidence.";
  }
  const id = randomUUID();
  assert.equal((await request("/jobs", "POST", input, id)).status, 202);
  const job = await finish(id);
  assert.equal(job.state, "succeeded", job.error);
  assert.ok(job.result.findings.length);
  for (const claim of job.result.findings) for (const ref of claim.evidence) {
    assert.equal(ref.sha256, sha256);
    assert.equal(ref.page, scan ? 2 : 1);
    assert.equal(ref.method, scan ? "ocr" : "pdf-text");
  }
  t.diagnostic(JSON.stringify({model: job.result.model, findings: job.result.findings, coverage: job.result.coverage}));
});
