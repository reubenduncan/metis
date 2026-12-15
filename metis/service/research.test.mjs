import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import http from "node:http";
import {Readable} from "node:stream";
import {setTimeout as sleep} from "node:timers/promises";
import {openLibrary} from "./library.mjs";
import {database} from "./database.mjs";
import {backup, restore} from "./backup.mjs";
import {libraryContext} from "./context.mjs";
import {tokenDigest} from "./members.mjs";
import {api, apiServer} from "./server.mjs";
import {ApiError} from "./errors.mjs";
import {researchProvider, runDiscovery} from "./research.mjs";
import {ocrSettings, pdfExtractionProfile} from "./extract.mjs";
import {startWorker} from "./worker.mjs";
import {textPdf} from "../fixtures/text-pdf.mjs";

const mixedScan = new URL("../fixtures/mixed-scan.pdf", import.meta.url);

test("interrupted research status reads return a retryable outage without exposing query details", async t => {
  const scope = randomUUID(), token = randomUUID(), jobId = randomUUID();
  let detail = "Connection terminated unexpectedly";
  const library = {jobs: {async job() {
    throw new Error(`select * from "metis_jobs" where "id" = '${jobId}' - ${detail}`);
  }}};
  const context = libraryContext(library, scope, tokenDigest(token), "/unused");
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null, translate: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  const url = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}/jobs/${jobId}`;
  const request = () => fetch(url, {headers: {authorization: "Bearer " + token}});
  const outage = await request();
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.get("retry-after"), "1");
  assert.deepEqual(await outage.json(), {error: "Library database is temporarily unavailable"});
  detail = "relation does not exist";
  const unexpected = await request();
  assert.equal(unexpected.status, 500);
  assert.equal(unexpected.headers.get("retry-after"), null);
  assert.deepEqual(await unexpected.json(), {error: "Internal service error"});
});

test("shared research history pages stable summaries and emits only visible job state changes", async t => {
  const scope = randomUUID(), itemId = randomUUID(), token = randomUUID(), sha256 = "a".repeat(64);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  t.after(() => library.close());
  const context = libraryContext(library, scope, tokenDigest(token), "/unused");
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true,
    provider: null, discover: null, translate: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  await library.put(itemId, randomUUID(), 0, {type: "report", title: "Estuary survey", attachments: [{sha256, name: "survey.pdf"}]});
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Capture", role: "capture"});
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const request = (path, credential = reader.token, method = "GET") =>
    fetch(base + path, {method, headers: {authorization: "Bearer " + credential}});
  const before = await library.changeCursor();
  assert.deepEqual(await (await request("/jobs")).json(), {jobs: [], next: null});

  const input = {mode: "extract", sources: [{itemId, sha256}]};
  const first = await library.jobs.submit(randomUUID(), input);
  assert.deepEqual(await library.jobs.submit(first.id, input), first);
  const claimed = await library.jobs.claim({localOnly: true});
  assert.equal(claimed.id, first.id);
  assert.equal(await library.jobs.renew(claimed), true);
  const result = {sources: [], coverage: []};
  assert.equal(await library.jobs.finish(claimed, result), true);
  assert.deepEqual((await (await request("/jobs/" + first.id)).json()).result, result);
  assert.deepEqual((await library.changes(before)).map(({kind, id, state}) => ({kind, id, state})),
    ["queued", "running", "succeeded"].map(state => ({kind: "research-job", id: first.id, state})));

  const all = [first];
  for (let i = 0; i < 26; ++i) all.push(await library.jobs.submit(randomUUID(), input));
  const sql = database(process.env.DATABASE_URL);
  t.after(() => sql.destroy());
  await sql("metis_jobs").where({library: scope}).update({created_ms: 123});
  const page = await (await request("/jobs")).json();
  const tail = await (await request("/jobs?after=" + encodeURIComponent(page.next))).json();
  const jobs = [...page.jobs, ...tail.jobs];
  assert.equal(page.jobs.length, 25);
  assert.equal(tail.next, null);
  assert.deepEqual(jobs.map(job => job.id), all.map(job => job.id).sort().reverse());
  assert.ok(jobs.every(job => !Object.hasOwn(job, "result") && job.createdAt === 123));
  assert.equal(jobs.find(job => job.id === first.id).input.sources[0].title, "Estuary survey");
  assert.equal((await request("/jobs?after=bad")).status, 400);
  assert.equal((await request("/jobs", capture.token)).status, 403);
  assert.equal((await request("/jobs/" + all[1].id, reader.token, "DELETE")).status, 403);
  const cancelled = await (await request("/jobs/" + all[1].id, token, "DELETE")).json();
  assert.equal(cancelled.state, "cancelled");
  const retried = await (await request("/jobs/" + all[1].id + "/retry", token, "POST")).json();
  assert.equal(retried.state, "queued");
});

test("replayed research controls leave newer job attempts intact", async t => {
  const [scope, itemId, token, cancelKey, retryKey, noOpKey] = Array.from({length: 6}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), "/unused");
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const sha256 = "d".repeat(64);
  await library.put(itemId, randomUUID(), 0, {type: "report", title: "Field survey", attachments: [{sha256, name: "survey.pdf"}]});
  const job = await library.jobs.submit(randomUUID(), {mode: "extract", sources: [{itemId, sha256}]});
  const jobUrl = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}/jobs/${job.id}`;
  const control = (action, key, credential = token) => fetch(jobUrl + (action === "retry" ? "/retry" : ""), {
    method: action === "retry" ? "POST" : "DELETE",
    headers: {authorization: "Bearer " + credential, "idempotency-key": key}
  });
  async function expectState(action, key, state) {
    const response = await control(action, key);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).state, state);
  }
  await expectState("cancel", cancelKey, "cancelled");
  await expectState("retry", retryKey, "queued");
  const beforeLateCancel = await library.changeCursor();
  await expectState("cancel", cancelKey, "queued");
  assert.equal(await library.changeCursor(), beforeLateCancel);

  const claim = await library.jobs.claim({localOnly: true});
  assert.equal(claim.id, job.id);
  await expectState("retry", noOpKey, "running");
  const [noOp] = await library.changes(beforeLateCancel).then(changes => changes.filter(change => change.kind === "research-job-control"));
  assert.equal(noOp.action, "retry");
  assert.equal(noOp.state, "running");
  assert.equal(await library.jobs.finish(claim, null, "Extraction failed"), true);
  const afterFailure = await library.changeCursor();
  await expectState("retry", retryKey, "failed");
  await expectState("retry", noOpKey, "failed");
  assert.equal(await library.changeCursor(), afterFailure);
  assert.equal((await control("retry", cancelKey)).status, 409);
  assert.equal((await control("retry", "invalid")).status, 400);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  assert.equal((await control("retry", retryKey, reader.token)).status, 403);
  await expectState("retry", randomUUID(), "queued");
});

test("extract jobs serve compact overviews and exact pages from a pinned source", async t => {
  const scope = randomUUID(), itemId = randomUUID(), token = randomUUID(), sha256 = "b".repeat(64);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), "/unused");
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Capture", role: "capture"});
  const base = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}/jobs/`;
  const request = (suffix, credential = reader.token) => fetch(base + suffix, {headers: {authorization: "Bearer " + credential}});

  await library.put(itemId, randomUUID(), 0, {type: "report", title: "Survey", attachments: [{sha256}]});
  const job = await library.jobs.submit(randomUUID(), {mode: "extract", sources: [
    {itemId, sha256, pageRange: {from: 1, to: 2}}, {itemId, sha256, pageRange: {from: 7, to: 11}}
  ]});
  const page = (number, text) => ({page: number, text, method: "pdf-text", truncated: false});
  const result = {sources: [
    {itemId, sha256, pages: [page(1, "A".repeat(32768)), page(2, "B".repeat(32768))]},
    {itemId, sha256, pages: [page(7, "Earlier snapshot"), {page: 9, text: "", method: null, truncated: false, ocrSkipped: true},
      {...page(11, "Recognized text"), method: "ocr", confidence: 84}]}
  ], coverage: []};
  assert.equal((await request(job.id + "/pages")).status, 409);
  const claim = await library.jobs.claim({localOnly: true});
  assert.equal(claim.id, job.id);
  assert.equal(await library.jobs.finish(claim, result), true);

  assert.deepEqual((await (await request(job.id)).json()).result, result);
  assert.equal((await request(job.id + "?includePageText=unknown")).status, 400);
  const overview = await (await request(job.id + "?includePageText=false")).json();
  assert.deepEqual(overview.result, {coverage: [], extractedSources: [
    {itemId, sha256, sourceIndex: 0, pages: 2, firstPage: 1, lastPage: 2},
    {itemId, sha256, sourceIndex: 1, pages: 3, firstPage: 7, lastPage: 11}
  ]});
  const source = {id: job.id, sourceIndex: 1, itemId, sha256};
  assert.deepEqual(await (await request(job.id + "/pages?sourceIndex=1&after=7")).json(),
    {...source, pages: [result.sources[1].pages[1]], next: 9});
  assert.deepEqual(await (await request(job.id + "/pages?sourceIndex=1&after=8&limit=4")).json(),
    {...source, pages: result.sources[1].pages.slice(1), next: null});
  assert.deepEqual(await (await request(job.id + "/pages?sourceIndex=1&after=11")).json(),
    {...source, pages: [], next: null});
  for (const query of ["sourceIndex=8", "after=-1", "limit=0", "limit=5", "after=2e1"]) {
    assert.equal((await request(job.id + "/pages?" + query)).status, 400);
  }
  assert.equal((await request(job.id + "/pages?sourceIndex=2")).status, 409);
  assert.equal((await request(randomUUID() + "/pages")).status, 404);
  assert.equal((await request(job.id + "/pages", capture.token)).status, 403);
});

async function researchLibrary(t, provider, attachment = new URL("../../test/tests/data/test.pdf", import.meta.url)) {
  const scope = randomUUID(), token = randomUUID(), itemId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-research-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token, root, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await db.close(); await rm(root, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  async function request(path, method = "GET", body, id = randomUUID(), credential = token) {
    return fetch(base + path, {method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": id}});
  }
  const bytes = Buffer.isBuffer(attachment) ? attachment : await readFile(attachment);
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

test("research can follow a moved pinned PDF while preserving its version and retry receipt", async t => {
  const {request, itemId, sha256, db} = await researchLibrary(t, null);
  const pageRange = {from: 2, to: 3};
  const input = {mode: "extract", sources: [{itemId, sha256, pageRange}]};
  const relocated = {...input, resolveMovedSources: true};
  const submit = (body, key) => request("/jobs", "POST", body, key);
  const legacyKey = randomUUID();
  const legacy = await submit(input, legacyKey);
  assert.equal(legacy.status, 202);
  const originalJob = await legacy.json();
  assert.equal((await submit({...input, resolveMovedSources: "true"})).status, 400);
  assert.equal((await submit({mode: "analyse", question: "Compare sources", sourceSearch: {query: "sources"}, resolveMovedSources: true})).status, 400);

  await db.patch(itemId, randomUUID(), 1, {attachments: []});
  assert.equal((await submit(relocated)).status, 404);
  const [holder, copy, alias] = Array.from({length: 3}, randomUUID);
  const attachment = {sha256, name: "Exact PDF.pdf", contentType: "application/pdf"};
  const retained = {id: holder, type: "report", title: "Retained reference"};
  const receipt = await db.importReferencePackage(randomUUID(), "a".repeat(64), retained, [attachment], undefined, {aliases: [alias]});
  assert.equal(receipt.id, holder);
  assert.equal((await submit(input)).status, 404);
  const legacyReplay = await (await submit({...input, resolveMovedSources: false}, legacyKey)).json();
  assert.equal(legacyReplay.id, originalJob.id);
  assert.deepEqual(legacyReplay.input, originalJob.input);
  assert.equal((await submit({...relocated, sources: [{itemId: randomUUID(), sha256}]})).status, 404);

  const key = randomUUID();
  const queued = await submit(relocated, key);
  assert.equal(queued.status, 202, await queued.clone().text());
  const job = await queued.json();
  assert.deepEqual(job.input.sources, [{itemId: holder, sha256, pageRange, title: retained.title, revision: 1}]);
  await db.put(copy, randomUUID(), 0, {type: "report", title: "Second copy", attachments: [attachment]});
  assert.equal((await submit(relocated)).status, 409);
  const replay = await (await submit(relocated, key)).json();
  assert.equal(replay.id, job.id);
  assert.deepEqual(replay.input, job.input);

  const fromAlias = await submit({...relocated, sources: [{itemId: alias, sha256}]});
  assert.equal(fromAlias.status, 202);
  assert.equal((await fromAlias.json()).input.sources[0].itemId, holder);
  await db.markDuplicate(itemId, randomUUID(), {baseRevision: 2, target: holder, targetRevision: 1});
  const fromDuplicate = await submit(relocated);
  assert.equal(fromDuplicate.status, 202);
  assert.equal((await fromDuplicate.json()).input.sources[0].itemId, holder);
});

test("a throttled research job releases its slot and retries after the provider deadline", {timeout: 20000}, async t => {
  const delayed = "What did the overview explain?", immediate = "Which tools are described?";
  const requests = [];
  const model = http.createServer(async (req, res) => {
    const payload = JSON.parse(Buffer.concat(await req.toArray()));
    const {question} = JSON.parse(payload.messages.at(-1).content);
    const firstDelayed = question === delayed && !requests.some(request => request.question === delayed);
    requests.push({question, at: Date.now()});
    if (firstDelayed) {
      res.writeHead(429, {"retry-after": "4"}).end("Provider quota exhausted");
    } else {
      res.end(JSON.stringify({choices: [{message: {content: '{"findings":[]}'}}]}));
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => {
    model.closeAllConnections();
    return new Promise(resolve => model.close(resolve));
  });
  const provider = {url: new URL("http://127.0.0.1:" + model.address().port), model: "throttled-model"};
  const {request, input, finish, db} = await researchLibrary(t, provider);
  const before = await db.changeCursor();
  async function submit(question) {
    const response = await request("/jobs", "POST", {...input, question});
    assert.equal(response.status, 202);
    return (await response.json()).id;
  }

  const id = await submit(delayed);
  let deferred;
  const deadline = Date.now() + 6500;
  do {
    deferred = await (await request("/jobs/" + id)).json();
    if (deferred.retryAt || !["queued", "running"].includes(deferred.state)) break;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.equal(deferred.state, "queued");
  assert.equal(deferred.attempts, 1);
  assert.equal(deferred.error, null);
  assert.ok(deferred.retryAt >= requests[0].at + 3900);
  const {jobs} = await (await request("/jobs")).json();
  assert.equal(jobs.find(job => job.id === id).retryAt, deferred.retryAt);

  const other = await submit(immediate);
  assert.equal((await finish(other)).state, "succeeded");
  const done = await finish(id);
  assert.equal(done.state, "succeeded");
  assert.equal(done.attempts, 2);
  assert.equal(done.retryAt, undefined);
  assert.deepEqual(requests.map(({question}) => question), [delayed, immediate, delayed]);
  assert.ok(requests[2].at >= deferred.retryAt - 50);
  assert.equal((await db.jobs.controls.read()).usage.attempts, 3);
  assert.deepEqual((await db.changes(before)).filter(change => change.id === id).map(change => change.state),
    ["queued", "running", "queued", "running", "succeeded"]);
});

test("AI policy requires opt-in before sending source text to a remote provider", () => {
  assert.equal(researchProvider({}), null);
  const env = {METIS_AI_URL: "https://provider.example/v1/chat/completions", METIS_AI_MODEL: "model"};
  assert.throws(() => researchProvider(env), /network policy/);
  assert.equal(researchProvider({...env, METIS_AI_ALLOW_REMOTE: "true"}).url.protocol, "https:");
  assert.throws(() => researchProvider({...env, METIS_AI_URL: "http://provider.example", METIS_AI_ALLOW_REMOTE: "true"}), /network policy/);
});

test("the optional embedding service has its own endpoint and key under the inference network policy", () => {
  const localChat = {METIS_AI_URL: "http://127.0.0.1/chat", METIS_AI_MODEL: "chat", METIS_AI_KEY: "chat-only"};
  const embedding = {METIS_AI_EMBEDDINGS_URL: "https://embedding.example/v1/embeddings", METIS_AI_EMBEDDINGS_MODEL: "embed"};
  assert.throws(() => researchProvider({...localChat, ...embedding}), /network policy/);
  assert.throws(() => researchProvider({...localChat, METIS_AI_EMBEDDINGS_MODEL: "missing URL"}), /both/);
  const configured = researchProvider({...localChat, ...embedding, METIS_AI_ALLOW_REMOTE: "true"});
  assert.equal(configured.embedding.url.hostname, "embedding.example");
  assert.equal(configured.embedding.key, undefined);
});

test("chat requests use reasoning effort when configured", async t => {
  const completions = [];
  const endpoint = http.createServer(async (req, res) => {
    const {reasoning_effort, temperature, max_tokens, max_completion_tokens} = JSON.parse(Buffer.concat(await req.toArray()));
    completions.push({reasoning_effort, temperature, max_tokens, max_completion_tokens});
    res.end(JSON.stringify({choices: [{message: {content: '{"queries":["archive history"]}'}}]}));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const env = {METIS_AI_URL: "http://127.0.0.1:" + endpoint.address().port, METIS_AI_MODEL: "fixture"};
  assert.throws(() => researchProvider({...env, METIS_AI_REASONING_EFFORT: "automatic"}), /METIS_AI_REASONING_EFFORT/);
  const catalog = async () => ({source: "fixture", results: []});
  for (const effort of ["", "low"]) {
    const provider = researchProvider({...env, METIS_AI_REASONING_EFFORT: effort});
    await runDiscovery("When did the archive open?", catalog, provider, AbortSignal.timeout(5000));
  }
  assert.deepEqual(completions, [
    {reasoning_effort: undefined, temperature: 0, max_tokens: 1800, max_completion_tokens: undefined},
    {reasoning_effort: "low", temperature: undefined, max_tokens: undefined, max_completion_tokens: 1800}
  ]);
});

test("discovery only contacts catalogues after validating a model's correction", async t => {
  const prompts = [], searches = [];
  const question = "When did the archive open?";
  const endpoint = http.createServer(async (req, res) => {
    const {messages} = JSON.parse(Buffer.concat(await req.toArray()));
    prompts.push(messages);
    const content = prompts.length % 2 === 1 ? '{"queries":[""]}' : '```json\n{"queries":["archive opening date"]}\n```';
    res.end(JSON.stringify({choices: [{message: {content}}]}));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const provider = {url: new URL("http://127.0.0.1:" + endpoint.address().port), model: "discovery-fixture"};
  const catalog = async params => {
    searches.push(params.get("q"));
    return {source: "fixture", results: []};
  };
  let reserved = 0;
  const reserve = async () => { reserved++; };
  const done = await runDiscovery(question, catalog, provider, AbortSignal.timeout(5000), {beforeInference: reserve});
  assert.equal(done.model, provider.model);
  assert.deepEqual(searches, ["archive opening date"]);
  assert.equal(reserved, 2);
  assert.match(prompts[1][0].content, /previous answer used invalid search terms/i);
  assert.deepEqual(prompts[0][1], prompts[1][1]);

  const blocked = async () => {
    if (++reserved === 4) throw new Error("No inference quota for a correction");
  };
  await assert.rejects(runDiscovery(question, catalog, provider, AbortSignal.timeout(5000), {beforeInference: blocked}), /no inference quota/i);
  assert.equal(prompts.length, 3);
  assert.deepEqual(searches, ["archive opening date"]);
});

test("indexed analysis selects distinct PDF versions with filters and replays the original sources after index changes", {timeout: 60000}, async t => {
  const quote = "Seagrass stabilised sediment in the brackish estuary following the restoration project.";
  const pages = Array.from({length: 207}, (_, n) => "Administrative notes for the survey appendix on page " + (n + 1));
  pages[205] = quote;
  const prompts = [];
  const model = http.createServer(async (req, res) => {
    const payload = JSON.parse(Buffer.concat(await req.toArray()));
    const prompt = JSON.parse(payload.messages.at(-1).content);
    prompts.push(prompt);
    const supporting = prompt.passages.find(passage => passage.text.includes(quote));
    const content = JSON.stringify({findings: supporting ? [{claim: "The survey recorded stabilised sediment.",
      evidence: [{passage: supporting.id, quote}]}] : []});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "indexed-research-fixture"}));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise(resolve => model.close(resolve)));
  const provider = {url: new URL("http://127.0.0.1:" + model.address().port), model: "indexed-research-fixture"};
  const {request, itemId, sha256, db, finish} = await researchLibrary(t, provider, textPdf(pages));
  const collection = randomUUID(), tag = "Field study";
  await db.collections.put(collection, randomUUID(), {baseRevision: 0, name: "Restoration studies"});
  await db.patch(itemId, randomUUID(), 1, {tags: [tag]});
  await db.collections.membership(collection, itemId, randomUUID(), true);
  async function reference(title, bytes, include, id = randomUUID()) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal((await request("/blobs/" + digest, "PUT", bytes)).status, 200);
    await db.put(id, randomUUID(), 0, {type: "report", title, tags: [tag], attachments: [{sha256: digest}]});
    if (include) await db.collections.membership(collection, id, randomUUID(), true);
    return {itemId: id, sha256: digest};
  }
  const weaker = await reference("Seagrass inventory", textPdf(["A seagrass inventory was recorded by shoreline observers."]), true);
  await reference("Duplicate survey copy", textPdf(pages), true, "ffffffff-ffff-ffff-ffff-ffffffffffff");
  const competing = textPdf(["Seagrass estuary sediment and glaciology entries matched in the general index."]);
  const outsider = await reference("Unrelated collection", competing, false);
  const trashed = await reference("Discarded report", competing, true);
  const extract = await request("/jobs", "POST", {mode: "extract", sources: [
    {itemId, sha256, pageRange: {from: 205, to: 207}}, weaker, outsider
  ]});
  assert.equal(extract.status, 202);
  const indexed = await finish((await extract.json()).id);
  assert.equal(indexed.state, "succeeded", indexed.error);
  await db.setTrash(trashed.itemId, randomUUID(), {baseRevision: 1, trashed: true});

  assert.equal((await request("/research/policy", "PUT", {inference: "local", externalDiscovery: false, dailyRequests: null})).status, 200);
  const question = "What did the restoration project find?";
  const query = "seagrass estuary sediment glaciology";
  const body = {mode: "analyse", question, sourceSearch: {query, collection, tag, limit: 2}};
  const key = randomUUID();
  const {token: reader} = await db.members.issue({name: "Reader", role: "reader"});
  assert.equal((await request("/jobs", "POST", body, key, reader)).status, 403);
  assert.equal((await request("/jobs", "POST", {...body, sources: []})).status, 400);
  assert.equal((await request("/jobs", "POST", {...body, sourceSearch: {...body.sourceSearch, tag: "Other study"}})).status, 404);
  const queued = await request("/jobs", "POST", body, key);
  assert.equal(queued.status, 202, await queued.clone().text());
  const finished = await finish(key);
  assert.equal(finished.state, "succeeded", finished.error);
  assert.deepEqual(finished.input.sourceSearch, body.sourceSearch);
  assert.deepEqual(finished.input.sources.map(({itemId, sha256, matchedPage}) => ({itemId, sha256, matchedPage})),
    [{itemId, sha256, matchedPage: 206}, {...weaker, matchedPage: 1}]);
  assert.ok(finished.input.sources[0].pageRange.from <= 206 && finished.input.sources[0].pageRange.to >= 206);
  const [evidence] = finished.result.findings[0].evidence;
  assert.deepEqual([evidence.itemId, evidence.sha256, evidence.page, evidence.quote], [itemId, sha256, 206, quote]);
  const savePath = "/jobs/" + key + "/annotations";
  const selection = {findingIndex: 0, evidenceIndex: 0};
  assert.equal((await request(savePath, "POST", selection, randomUUID(), reader)).status, 403);
  assert.equal((await request(savePath, "POST", {...selection, findingIndex: -1})).status, 400);
  assert.equal((await request(savePath, "POST", {...selection, evidenceIndex: 10})).status, 404);
  const saveKey = randomUUID();
  const [saved, duplicate] = await Promise.all([saveKey, randomUUID()].map(async requestId => {
    const response = await request(savePath, "POST", selection, requestId);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }));
  assert.equal(saved.id, duplicate.id);
  assert.deepEqual([saved.created, duplicate.created].sort(), [false, true]);
  assert.deepEqual(await (await request(savePath, "POST", selection, saveKey)).json(), saved);
  const annotationPath = "/items/" + itemId + "/annotations";
  const input = {kind: "page-note", attachment: sha256, page: 206, baseRevision: 1, comment: "Checked against the survey"};
  assert.equal((await request(annotationPath + "/" + saved.id, "PUT", input)).status, 200);
  const {annotations} = await (await request(annotationPath + "?attachment=" + sha256 + "&page=206", "GET", undefined, randomUUID(), reader)).json();
  assert.deepEqual(annotations, [{id: saved.id, item: itemId, attachment: sha256, page: 206, revision: 2, kind: "page-note",
    comment: input.comment, researchEvidence: {jobId: key, findingIndex: 0, evidenceIndex: 0, method: "pdf-text",
      start: evidence.start, end: evidence.end, quote, model: "indexed-research-fixture"}}]);
  assert.equal((await request(annotationPath + "/" + saved.id, "DELETE", {baseRevision: 2})).status, 200);
  assert.equal((await (await request(savePath, "POST", selection)).json()).deleted, true);
  assert.deepEqual(await db.annotations.list(itemId, {attachment: sha256, page: 206}), {annotations: [], next: null});
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].question, question);

  for (const id of [itemId, weaker.itemId, "ffffffff-ffff-ffff-ffff-ffffffffffff"]) {
    await db.collections.membership(collection, id, randomUUID(), false);
  }
  assert.equal((await request("/jobs", "POST", body)).status, 404);
  const replay = await request("/jobs", "POST", body, key);
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), finished);
  assert.equal((await request("/jobs", "POST", {...body, question: "Different question"}, key)).status, 409);
  const record = await db.get(itemId);
  await db.patch(itemId, randomUUID(), record.revision, {attachments: []});
  const detached = await request(savePath, "POST", selection);
  assert.equal(detached.status, 200);
  const {id: detachedId, created: createdAgain, deleted} = await detached.json();
  assert.deepEqual({detachedId, createdAgain, deleted}, {detachedId: saved.id, createdAgain: false, deleted: true});
});

test("research jobs use a policy-approved embedding request and fall back with the final inference slot", {timeout: 30000}, async t => {
  const quote = "Customers stopped renewing their subscriptions once prices increased.";
  const pages = Array.from({length: 24}, (_, index) => "Administrative notes about the quarterly statements on page " + (index + 1));
  pages[18] = quote;
  const requests = [];
  let malformed = false;
  const endpoint = http.createServer(async (req, res) => {
    const payload = JSON.parse(Buffer.concat(await req.toArray()));
    requests.push({path: req.url, token: req.headers.authorization});
    if (req.url === "/embeddings") {
      const data = payload.input.map((text, index) => ({index: malformed ? 0 : index,
        embedding: index === 0 || text === quote ? [1, 0] : [0, 1]}));
      res.end(JSON.stringify({data: data.reverse()}));
      return;
    }
    const {passages} = JSON.parse(payload.messages.at(-1).content);
    const evidence = passages.find(passage => passage.text === quote);
    const findings = evidence ? [{claim: "Customers did not renew after a price increase", evidence: [{passage: evidence.id, quote}]}] : [];
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({findings})}}]}));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const origin = "http://127.0.0.1:" + endpoint.address().port;
  const provider = researchProvider({METIS_AI_URL: origin + "/chat", METIS_AI_MODEL: "chat", METIS_AI_KEY: "chat-key",
    METIS_AI_EMBEDDINGS_URL: origin + "/embeddings", METIS_AI_EMBEDDINGS_MODEL: "fixture", METIS_AI_EMBEDDINGS_KEY: "embedding-key"});
  const {request, input, finish} = await researchLibrary(t, provider, textPdf(pages));
  async function setLimit(dailyRequests) {
    assert.equal((await request("/research/policy", "PUT", {inference: "local", dailyRequests, externalDiscovery: false})).status, 200);
  }
  async function run() {
    const id = randomUUID();
    assert.equal((await request("/jobs", "POST", {...input, mode: "find", question: "What caused client churn?"}, id)).status, 202);
    const job = await finish(id);
    assert.equal(job.state, "succeeded", job.error);
    return job.result;
  }
  const count = async () => (await (await request("/research/policy")).json()).usage.attempts;
  await setLimit(1);
  assert.deepEqual((await run()).retrieval, {method: "lexical"});
  assert.equal(await count(), 1);
  assert.deepEqual(requests, [{path: "/chat", token: "Bearer chat-key"}]);

  await setLimit(3);
  const answer = await run();
  assert.deepEqual(answer.retrieval, {method: "hybrid", embeddingModel: "fixture"});
  assert.deepEqual(answer.findings[0].evidence[0], {...input.sources[0], page: 19, start: 0, end: quote.length, quote, method: "pdf-text"});
  assert.deepEqual(requests.slice(1), [{path: "/embeddings", token: "Bearer embedding-key"}, {path: "/chat", token: "Bearer chat-key"}]);
  assert.equal(await count(), 3);

  malformed = true;
  await setLimit(5);
  assert.deepEqual((await run()).retrieval, {method: "lexical"});
  assert.equal(await count(), 5);

  provider.embedding.url = new URL("https://outside-library-policy.invalid/embeddings");
  await setLimit(7);
  assert.deepEqual((await run()).retrieval, {method: "lexical"});
  assert.equal(await count(), 6);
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

test("PDF extraction profiles follow OCR data contents across worker installations", async t => {
  const roots = await Promise.all([0, 1].map(() => mkdtemp(join(tmpdir(), "metis-ocr-profile-"))));
  t.after(() => Promise.all(roots.map(root => rm(root, {recursive: true, force: true}))));
  const files = roots.map(root => join(root, "eng.traineddata.gz"));
  await Promise.all(files.map(file => writeFile(file, "test trained data")));
  const settings = dataDir => ({dataDir, languages: ["eng"]});
  const first = await pdfExtractionProfile(settings(roots[0]));
  assert.equal(await pdfExtractionProfile(settings(roots[1])), first);
  await writeFile(files[1], "changed trained data");
  assert.notEqual(await pdfExtractionProfile(settings(roots[1])), first);
});

test("research API verifies page quotes and allows a failed job to be retried", async t => {
  let inventQuote = true, calls = 0;
  const provider = http.createServer(async (req, res) => {
    calls++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const prompt = JSON.parse(Buffer.concat(chunks));
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const first = passages[0];
    const quote = inventQuote ? "The source does not say this." : first.text;
    const content = JSON.stringify({findings: [{claim: "Zotero helps organize research.", evidence: [{passage: first.id, quote}]}]});
    res.end(JSON.stringify({choices: [{message: {content: inventQuote ? content : "```json\n" + content + "\n```"}}], model: "test-model"}));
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
  assert.equal(calls, 2);
  inventQuote = false;
  assert.equal((await request("/jobs/" + id + "/retry", "POST", {})).status, 200);
  const completed = await finish(id);
  assert.equal(completed.state, "succeeded", completed.error);
  const ref = completed.result.findings[0].evidence[0];
  assert.equal(ref.sha256, sha256);
  assert.equal(ref.page, 1);
  assert.match(ref.quote, /research sources/);
  assert.equal(completed.attempts, 2);
  assert.equal(calls, 3);
  const another = await db.jobs.submit(randomUUID(), input);
  await db.jobs.cancel(another.id);
  assert.equal((await db.jobs.job(another.id)).state, "cancelled");
});

test("metadata extraction anchors exact text for one reference and rejects ambiguous or partial matches", async t => {
  let value = "Zotero";
  const provider = http.createServer(async (req, res) => {
    await req.toArray();
    const content = JSON.stringify({findings: [{field: "title", claim: "Title of the work", value}]});
    res.end(JSON.stringify({choices: [{message: {content}}]}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const {request, input, finish, itemId, sha256, db} = await researchLibrary(t, {
    url: new URL("http://127.0.0.1:" + provider.address().port), model: "metadata-fixture"
  });
  const parse = {...input, mode: "parse"};
  async function run(data) {
    const id = randomUUID();
    assert.equal((await request("/jobs", "POST", data, id)).status, 202);
    return finish(id);
  }
  const job = await run(parse);
  assert.equal(job.state, "succeeded", job.error);
  assert.deepEqual(job.result.findings[0].evidence[0], {itemId, sha256, page: 1, start: 0, end: 6,
    quote: value, method: "pdf-text", attribution: "literal-match"});
  value = "Zoter";
  assert.match((await run(parse)).error, /without evidence/);
  value = "Zotero";
  const second = randomUUID();
  await db.put(second, randomUUID(), 0, {type: "book", title: "A different reference", attachments: [{sha256}]});
  assert.match((await run({...parse, sources: [...parse.sources, {itemId: second, sha256}]})).error, /without evidence/);
});

test("metadata extraction proposes specialist fields from pinned film credits and court records", {timeout: 15000}, async t => {
  const director = [{given: "Akira", family: "Mori"}], writer = [{given: "Eva", family: "Voss"}];
  const film = "Director: Akira Mori. Script writer: Eva Voss. Medium: Celluloid. Premiere: Bristol.";
  const ruling = "Regional Court. Docket 42-R. Jurisdiction: South District.";
  const printed = [
    ["director", director, "Director: Akira Mori"], ["script-writer", writer, "Script writer: Eva Voss"],
    ["authority", "Regional Court", "Regional Court"], ["jurisdiction", "South District", "Jurisdiction: South District"],
    ["event-place", "Bristol", "Premiere: Bristol"], ["medium", "Celluloid", "Medium: Celluloid"]
  ];
  let system;
  const model = http.createServer(async (req, res) => {
    const prompt = JSON.parse(Buffer.concat(await req.toArray()));
    system = prompt.messages[0].content;
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const evidence = quote => ({passage: passages.find(passage => passage.text.includes(quote))?.id, quote});
    const findings = printed.map(([field, value, quote]) => ({field, value, claim: quote, evidence: [evidence(quote)]}));
    findings.push(
      {field: "authority", claim: "Regional Court", evidence: [evidence("Regional Court")]},
      {field: "director", claim: "Director", value: "Akira Mori", evidence: [evidence("Director: Akira Mori")]},
      {field: "authority", claim: "Court", value: "Regional Court", evidence: [evidence(film), evidence(ruling)]}
    );
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({findings})}}]}));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise(resolve => model.close(resolve)));
  const {request, input, finish, itemId, sha256, db} = await researchLibrary(t,
    {url: new URL("http://127.0.0.1:" + model.address().port), model: "specialist-fixture"}, textPdf([film]));
  const courtId = randomUUID(), courtPdf = textPdf([ruling]);
  const courtDigest = createHash("sha256").update(courtPdf).digest("hex");
  assert.equal((await request("/blobs/" + courtDigest, "PUT", courtPdf)).status, 200);
  await db.put(courtId, randomUUID(), 0, {type: "legal_case", title: "River Watch v. Land Office", attachments: [{sha256: courtDigest}]});
  const sources = [...input.sources, {itemId: courtId, sha256: courtDigest}];
  const submitted = await request("/jobs", "POST", {mode: "parse", sources});
  assert.equal(submitted.status, 202);
  const job = await finish((await submitted.json()).id);
  assert.equal(job.state, "succeeded", job.error);
  assert.deepEqual(job.result.metadataProposals, printed.map(([field, value], index) =>
    ({field, value, index, itemId: index === 2 || index === 3 ? courtId : itemId})));
  assert.match(system, /script-writer/);
  assert.match(system, /jurisdiction/);
  assert.equal(job.result.promptVersion, "research-metadata-v4");
  for (const {index, itemId: reference} of job.result.metadataProposals) {
    assert.deepEqual(job.result.findings[index].evidence.map(ref => [ref.itemId, ref.sha256, ref.page, ref.quote]),
      [[reference, reference === courtId ? courtDigest : sha256, 1, printed[index][2]]]);
  }
  assert.equal((await db.get(itemId)).data.director, undefined);
  assert.equal((await db.get(courtId)).data.authority, undefined);
  const approve = (id, findings) => request("/items/" + id + "/metadata-approval", "POST", {jobId: job.id, baseRevision: 1, findings});
  assert.equal((await approve(itemId, [2])).status, 422);
  assert.equal((await approve(courtId, [6])).status, 422);
  assert.equal((await approve(itemId, [0, 4, 5])).status, 200);
  assert.equal((await approve(courtId, [2, 3])).status, 200);
  assert.equal((await db.get(itemId)).data["script-writer"], undefined);
  for (const [q, id] of [["Akira Mori Bristol Celluloid", itemId], ["Regional Court South District", courtId]]) {
    const found = await request("/items?" + new URLSearchParams({mode: "metadata", q}));
    assert.equal(found.status, 200);
    assert.deepEqual((await found.json()).items.map(item => item.id), [id]);
  }
});

test("research reuses indexed OCR across references to the same PDF and keeps exact page evidence", {timeout: 30000}, async t => {
  const scope = randomUUID(), owner = randomUUID(), original = randomUUID(), copy = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-reused-extraction-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const sql = database(process.env.DATABASE_URL);
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const quote = "the archive opened in 1974";
  const seen = [];
  const endpoint = http.createServer(async (req, res) => {
    const {messages} = JSON.parse(Buffer.concat(await req.toArray()));
    const {passages} = JSON.parse(messages[1].content);
    seen.push(passages);
    const passage = passages.find(value => value.text.includes(quote));
    const findings = [{claim: "The archive opened in 1974.", evidence: [{passage: passage?.id, quote}]}];
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({findings})}}]}));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const opens = [];
  let available = true;
  const blobs = {...context.blobs, open(digest) {
    opens.push(digest);
    return context.blobs.open(digest);
  }, describe(digest) {
    if (!available) throw new ApiError(404, "Attachment not found");
    return context.blobs.describe(digest);
  }};
  const provider = {url: new URL("http://127.0.0.1:" + endpoint.address().port), model: "cache-fixture"};
  const worker = startWorker(library.jobs, blobs, provider, ocrSettings(), null);
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider, worker, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await Promise.all([library.close(), sql.destroy(), new Promise(resolve => endpoint.close(resolve))]);
    await rm(root, {recursive: true, force: true});
  });
  const bytes = await readFile(mixedScan);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await blobs.put(sha256, Readable.from([bytes]));
  const item = {type: "report", title: "Archive survey", attachments: [{name: "Survey.pdf", sha256}]};
  await library.put(original, randomUUID(), 0, item);
  await library.put(copy, randomUUID(), 0, {...item, title: "Copy with a separate reference ID"});
  const wait = async read => {
    for (let count = 0; count < 120; count++) {
      const job = await read();
      if (job && !["queued", "running"].includes(job.state)) return job;
      await sleep(50);
    }
    assert.fail("Research worker did not finish");
  };
  worker.wake();
  const indexed = await wait(() => sql("metis_jobs").where({library: scope, index_sha: sha256}).first("id", "state", "output"));
  assert.equal(indexed.state, "succeeded");
  assert.deepEqual(opens, [sha256]);
  const request = (path, method = "GET", body) => fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${scope}${path}`,
    {method, body: JSON.stringify(body), headers: {authorization: "Bearer " + owner, "content-type": "application/json", "idempotency-key": randomUUID()}});
  async function run(mode, pageRange) {
    const response = await request("/jobs", "POST", {mode, question: "When did the archive open?",
      sources: [{itemId: copy, sha256, ...(pageRange && {pageRange})}]});
    assert.equal(response.status, 202);
    const {id} = await response.json();
    return wait(() => library.jobs.job(id));
  }

  const result = await run("analyse");
  assert.equal(result.state, "succeeded", result.error);
  assert.deepEqual(opens, [sha256]);
  const [evidence] = result.result.findings[0].evidence;
  assert.deepEqual([evidence.itemId, evidence.sha256, evidence.page, evidence.quote, evidence.method], [copy, sha256, 2, quote, "ocr"]);
  assert.equal(evidence.ocrRects.length, 1);
  const indexedPublic = await (await request("/jobs/" + indexed.id)).json();
  assert.deepEqual(Object.keys(indexedPublic.result).sort(), ["coverage", "ocrLanguages", "sources"]);
  assert.equal(indexedPublic.result.sources[0].pages[1].ocrWords, undefined);

  const lastPage = {from: 2, to: 2};
  const explicit = await run("extract", lastPage);
  assert.equal(explicit.state, "succeeded", explicit.error);
  assert.deepEqual(opens, [sha256, sha256]);
  const ranged = await run("analyse", lastPage);
  assert.equal(ranged.state, "succeeded", ranged.error);
  assert.deepEqual(ranged.result.findings[0].evidence, [evidence]);
  assert.deepEqual(opens, [sha256, sha256]);
  assert.ok(seen[1].every(passage => passage.id.startsWith("s0p2")));

  const destination = process.env.RESTORE_DATABASE_URL;
  await t.test("a cross-engine archive keeps reusable OCR evidence", {skip: !destination || destination === process.env.DATABASE_URL}, async () => {
    const archive = join(root, "archive"), restoredFiles = join(root, "restored");
    const restored = await openLibrary(destination, scope);
    try {
      await backup(process.env.DATABASE_URL, scope, root, archive);
      await restore(destination, scope, restoredFiles, archive);
      const profile = await pdfExtractionProfile(ocrSettings());
      const extracted = await restored.jobs.reusableExtraction({itemId: copy, sha256, pageRange: lastPage}, profile);
      assert.equal(extracted.totalPages, 2);
      assert.equal(extracted.pages[0].page, 2);
      assert.match(extracted.pages[0].text, /archive opened in 1974/);
      assert.ok(extracted.pages[0].ocrWords.some(word => word.rect));
      assert.equal((await restored.jobs.job(explicit.id)).result.pdfExtraction, undefined);
    } finally { await restored.close(); }
  });

  available = false;
  const missing = await run("analyse");
  assert.equal(missing.state, "failed");
  assert.match(missing.error, /Attachment not found/);
  assert.equal(seen.length, 2);

  available = true;
  const earlierOutput = JSON.parse(indexed.output);
  earlierOutput.pdfExtraction.profile = "0".repeat(64);
  const indexJob = sql("metis_jobs").where({library: scope, id: indexed.id});
  await indexJob.clone().update({output: JSON.stringify(earlierOutput)});
  const changedProfile = await run("analyse");
  assert.equal(changedProfile.state, "succeeded", changedProfile.error);
  assert.deepEqual(changedProfile.result.findings[0].evidence, [evidence]);
  assert.deepEqual(opens, [sha256, sha256, sha256]);

  delete earlierOutput.pdfExtraction;
  await indexJob.update({output: JSON.stringify(earlierOutput)});
  const legacyIndex = await run("analyse");
  assert.equal(legacyIndex.state, "succeeded", legacyIndex.error);
  assert.equal(legacyIndex.result.inputHash, result.result.inputHash);
  assert.deepEqual(opens, [sha256, sha256, sha256, sha256]);
});

test("research retries an incomplete final answer once and never uses provider reasoning as evidence", {timeout: 20000}, async t => {
  const prompts = new Map();
  const quote = "Zotero";
  const endpoint = http.createServer(async (req, res) => {
    const payload = JSON.parse(Buffer.concat(await req.toArray()));
    const [system, user] = payload.messages.map(message => message.content);
    const {question, passages} = JSON.parse(user);
    const calls = prompts.get(question) ?? [];
    calls.push({system, user});
    prompts.set(question, calls);
    const passage = passages.find(candidate => candidate.text.includes(quote));
    const answer = excerpt => JSON.stringify({findings: [{claim: "The page names Zotero",
      evidence: [{passage: passage.id, quote: excerpt}]}]});
    const valid = answer(quote);
    let finish_reason = "stop", message = {content: valid};
    if (question === "Retry a truncated response" && calls.length === 1) {
      finish_reason = "length";
      message = {content: '{"findings":[{"claim":"Incomplete claim'};
    } else if (question === "Fail after a bad correction") {
      message = {content: calls.length === 1 ? "Malformed model output" : answer("invented quote")};
    } else if (question === "Require a final answer") {
      message = {content: null, reasoning: valid};
    } else if (question === "Honor a refusal") {
      finish_reason = "content_filter";
      message = {content: valid, refusal: "The provider declined to answer"};
    }
    res.end(JSON.stringify({choices: [{finish_reason, message}]}));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const {request, input, finish, itemId, sha256} = await researchLibrary(t,
    {url: new URL("http://127.0.0.1:" + endpoint.address().port), model: "repair-fixture"});
  const policy = {inference: "local", dailyRequests: 6, externalDiscovery: false};
  assert.equal((await request("/research/policy", "PUT", policy)).status, 200);
  async function run(question) {
    const response = await request("/jobs", "POST", {...input, question});
    assert.equal(response.status, 202);
    return finish((await response.json()).id);
  }

  const recovered = await run("Retry a truncated response");
  assert.equal(recovered.state, "succeeded", recovered.error);
  assert.equal(recovered.attempts, 1);
  const [{evidence: [evidence]}] = recovered.result.findings;
  assert.deepEqual([evidence.itemId, evidence.sha256, evidence.page, evidence.quote], [itemId, sha256, 1, quote]);
  const [original, repaired] = prompts.get("Retry a truncated response");
  assert.equal(repaired.user, original.user);
  assert.match(repaired.system, /output limit.*compact/i);
  assert.doesNotMatch(repaired.system, /Incomplete claim/);

  for (const [question, error, calls] of [
    ["Fail after a bad correction", /quote does not match/i, 2],
    ["Require a final answer", /reasoning without a final answer/i, 1],
    ["Honor a refusal", /provider declined/i, 1]
  ]) {
    const failed = await run(question);
    assert.equal(failed.state, "failed");
    assert.match(failed.error, error);
    assert.equal(failed.result, null);
    assert.equal(prompts.get(question).length, calls);
  }
  assert.equal((await (await request("/research/policy")).json()).usage.attempts, 6);
});

test("one correction can recover an exact OCR quote and counts against the research budget", {timeout: 20000}, async t => {
  const quote = "the archive opened in 1974";
  const prompts = [];
  const provider = http.createServer(async (req, res) => {
    const input = JSON.parse(Buffer.concat(await req.toArray()));
    const [system, user] = input.messages.map(message => message.content);
    prompts.push({system, user});
    const {passages} = JSON.parse(user);
    const scan = passages.find(passage => passage.text.includes(quote));
    const content = JSON.stringify({findings: [{claim: "The archive opened in 1974.",
      evidence: [{passage: scan?.id, quote: prompts.length === 2 ? quote : "the archive opened in 1984",
        ocrRects: [[0, 0, 1, 1]]}]}]});
    res.end(JSON.stringify({choices: [{message: {content}}]}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const {request, input, finish, itemId, sha256} = await researchLibrary(t,
    {url: new URL("http://127.0.0.1:" + provider.address().port), model: "test-model"}, mixedScan);
  const policy = {inference: "local", dailyRequests: 3, externalDiscovery: false};
  assert.equal((await request("/research/policy", "PUT", policy)).status, 200);
  const id = randomUUID();
  assert.equal((await request("/jobs", "POST", input, id)).status, 202);
  const job = await finish(id);
  assert.equal(job.state, "succeeded", job.error);
  assert.equal(job.attempts, 1);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].user, prompts[0].user);
  assert.match(prompts[1].system, /previous answer/i);
  assert.equal((await (await request("/research/policy")).json()).usage.attempts, 2);
  const [{ocrRects, ...evidence}] = job.result.findings[0].evidence;
  assert.deepEqual(evidence, {itemId, sha256, page: 2, method: "ocr", quote, start: 26, end: 26 + quote.length});
  assert.equal(ocrRects.length, 1);
  const [[left, bottom, right, top]] = ocrRects;
  assert.ok(left > 260 && left < 270 && right > 480 && right < 492 && bottom > 325 && top < 355);
  assert.equal((await request("/jobs/" + id + "/annotations", "POST", {findingIndex: 0, evidenceIndex: 0})).status, 200);
  const marks = await request(`/items/${itemId}/annotations?attachment=${sha256}&page=2`);
  const {annotations: [note]} = await marks.json();
  assert.deepEqual(note.researchEvidence.ocrRects, ocrRects);
  assert.deepEqual(job.result.coverage[0].ocrPages, [2]);

  const denied = randomUUID();
  assert.equal((await request("/jobs", "POST", input, denied)).status, 202);
  const limited = await finish(denied);
  assert.equal(limited.state, "failed");
  assert.match(limited.error, /daily inference request limit/i);
  assert.equal(prompts.length, 3);
  assert.equal((await (await request("/research/policy")).json()).usage.attempts, 3);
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

test("configured live model compares indexed text and scanned pages and saves the evidence", {
  skip: !process.env.METIS_TEST_LIVE_AI && "Requires a configured local inference server", timeout: 165000
}, async t => {
  const {request, finish, itemId, sha256, db} = await researchLibrary(t, researchProvider(), mixedScan);
  const text = textPdf(["The archive closed in 1996."]);
  const scan = {itemId, sha256};
  const transcript = {itemId: randomUUID(), sha256: createHash("sha256").update(text).digest("hex")};
  assert.equal((await request("/blobs/" + transcript.sha256, "PUT", text)).status, 200);
  const data = {type: "report", title: "Closure record", attachments: [{sha256: transcript.sha256}]};
  assert.equal((await request("/items/" + transcript.itemId, "PUT", {baseRevision: 0, data})).status, 200);

  const extraction = await request("/jobs", "POST", {mode: "extract", sources: [scan, transcript]});
  assert.equal(extraction.status, 202);
  const indexed = await finish((await extraction.json()).id);
  assert.equal(indexed.state, "succeeded", indexed.error);
  const question = "Compare the archive's opening and closing dates. Quote an exact phrase with the year from each record.";
  const response = await request("/jobs", "POST", {mode: "analyse", question, sourceSearch: {query: "archive", limit: 2}});
  assert.equal(response.status, 202, await response.clone().text());
  const job = await finish((await response.json()).id);
  assert.equal(job.state, "succeeded", job.error);
  assert.deepEqual(new Set(job.input.sources.map(({itemId}) => itemId)), new Set([scan.itemId, transcript.itemId]));
  const claims = job.result.findings.map(({claim}) => claim).join(" ");
  assert.match(claims, /\b1974\b/);
  assert.match(claims, /\b1996\b/);
  const citations = job.result.findings.flatMap(({evidence}, findingIndex) =>
    evidence.map((ref, evidenceIndex) => ({ref, findingIndex, evidenceIndex})));
  const opening = citations.find(({ref}) => ref.itemId === scan.itemId && ref.quote.includes("1974"));
  const closing = citations.find(({ref}) => ref.itemId === transcript.itemId && ref.quote.includes("1996"));
  assert.ok(opening && closing, "The comparison must cite both dates from their respective PDFs");
  assert.deepEqual([opening.ref.sha256, opening.ref.page, opening.ref.method], [scan.sha256, 2, "ocr"]);
  assert.deepEqual([closing.ref.sha256, closing.ref.page, closing.ref.method], [transcript.sha256, 1, "pdf-text"]);
  for (const {ref} of [opening, closing]) {
    const page = indexed.result.sources.find(source => source.sha256 === ref.sha256).pages.find(page => page.page === ref.page);
    assert.equal(page.text.slice(ref.start, ref.end), ref.quote);
  }

  const {ref, findingIndex, evidenceIndex} = opening;
  const save = await request(`/jobs/${job.id}/annotations`, "POST", {findingIndex, evidenceIndex});
  assert.equal(save.status, 200);
  const saved = await save.json();
  const reader = await db.members.issue({name: "Archive collaborator", role: "reader"});
  const annotationPath = `/items/${scan.itemId}/annotations?attachment=${scan.sha256}&page=2`;
  const shared = await request(annotationPath, "GET", undefined, randomUUID(), reader.token);
  assert.equal(shared.status, 200);
  const {annotations: [note]} = await shared.json();
  assert.equal(note.id, saved.id);
  assert.deepEqual(note.researchEvidence, {jobId: job.id, findingIndex, evidenceIndex, model: job.result.model,
    method: ref.method, start: ref.start, end: ref.end, quote: ref.quote, ...(ref.ocrRects && {ocrRects: ref.ocrRects})});
  t.diagnostic(JSON.stringify({model: job.result.model, claims, sharedQuote: ref.quote}));
});

test("configured live model proposes PDF metadata for explicit approval", {
  skip: !process.env.METIS_TEST_LIVE_AI && "Requires a configured local inference server", timeout: 145000
}, async t => {
  const title = "Collected River Surveys";
  const {request, input, finish, itemId, sha256} = await researchLibrary(t, researchProvider(), textPdf([title]));
  const response = await request("/jobs", "POST", {...input, mode: "parse", question: "Extract only the title printed on this page."});
  assert.equal(response.status, 202, await response.clone().text());
  const job = await finish((await response.json()).id);
  assert.equal(job.state, "succeeded", job.error);
  const proposal = job.result.metadataProposals?.find(proposal => proposal.field === "title" && proposal.value === title);
  assert.ok(proposal, "The original printed title must be available for review");
  const evidence = job.result.findings[proposal.index].evidence[0];
  assert.deepEqual([evidence.itemId, evidence.sha256, evidence.page, evidence.quote], [itemId, sha256, 1, title]);
  const path = "/items/" + itemId;
  const original = await (await request(path)).json();
  assert.equal(original.data.title, "Zotero overview");
  const approved = await request(path + "/metadata-approval", "POST", {jobId: job.id,
    baseRevision: original.revision, findings: [proposal.index]});
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await (await request(path)).json()).data.title, title);
});
