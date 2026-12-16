import assert from "node:assert/strict";
import {execFile, spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {parse} from "yaml";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

const exec = promisify(execFile);
const local = path => fileURLToPath(new URL(path, import.meta.url));
const {version} = JSON.parse(await readFile(local("../package.json"), "utf8"));

async function changeEdge(t, env) {
  const attempts = [];
  let retryAt;
  const edge = createServer(async (request, response) => {
    const url = new URL(request.url, env.METIS_API_ORIGIN);
    if (request.method !== "GET" || url.origin !== env.METIS_API_ORIGIN ||
        url.pathname !== `/v1/libraries/${env.METIS_LIBRARY_ID}/changes` ||
        request.headers.authorization !== "Bearer " + env.METIS_TOKEN) {
      response.writeHead(403).end();
      return;
    }
    const step = attempts.length;
    attempts.push({after: url.searchParams.get("after"), started: Date.now()});
    if (step === 0) return response.writeHead(429, {"Retry-After": "1"}).end("Capacity is busy");
    if (step === 1) return request.socket.destroy();
    if (step === 3) {
      const header = new Date(Date.now() + 1600).toUTCString();
      retryAt = Date.parse(header);
      return response.writeHead(503, {"Retry-After": header, "Content-Type": "text/html"}).end("<p>Gateway unavailable</p>");
    }
    if (step === 4 || step >= 6) return response.writeHead(200, {"Content-Type": "application/json"}).end('{"changes":[]}');
    try {
      const upstream = await fetch(url, {headers: {authorization: request.headers.authorization}});
      assert.equal(upstream.status, 200);
      const {changes} = await upstream.json();
      assert.ok(changes.length);
      response.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify({changes: changes.slice(0, 1)}));
    } catch (error) { response.writeHead(500).end(error.message); }
  });
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  t.after(() => new Promise(resolve => { edge.close(resolve); edge.closeAllConnections(); }));
  return {
    origin: "http://127.0.0.1:" + edge.address().port,
    verified(after, next) {
      assert.deepEqual(attempts.slice(0, 6).map(attempt => attempt.after), [after, after, after, next, next, next]);
      assert.ok(attempts[1].started - attempts[0].started >= 950, "The follower retried before Retry-After elapsed");
      assert.ok(attempts[4].started >= retryAt, "The follower ignored an HTTP-date Retry-After");
    }
  };
}

test("the installed SDKs and CLI share authenticated reference workflows and owner controls", {timeout: 90000}, async t => {
  const consumer = await mkdtemp(join(tmpdir(), "metis-sdk-consumer-"));
  const [scope, owner] = Array.from({length: 2}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const publicOrigin = "https://library.example.test";
  const previousOrigin = process.env.METIS_MCP_ORIGIN;
  let server;
  try {
    process.env.METIS_MCP_ORIGIN = publicOrigin;
    server = api(library, scope, owner, join(consumer, "blobs"), null, async params => {
      const doi = params.get("doi");
      return {source: "crossref", results: [{data: {type: "book", title: "Found in a catalogue", DOI: doi, publisher: "Catalogue publisher"},
        evidence: {provider: "Crossref", url: "https://api.crossref.org/works/" + encodeURIComponent(doi)}}]};
    });
  } finally {
    if (previousOrigin === undefined) delete process.env.METIS_MCP_ORIGIN;
    else process.env.METIS_MCP_ORIGIN = previousOrigin;
  }
  t.after(async () => {
    await server.shutdown();
    await library.close();
    await rm(consumer, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const editor = await library.members.issue({name: "SDK editor", role: "editor"});
  const pdf = local("../../test/tests/data/wonderland_short.pdf");
  const schema = parse(await readFile(local("../openapi.yaml"), "utf8"));
  const operations = Object.values(schema.paths).flatMap(path => Object.values(path).flatMap(operation => operation.operationId ?? []));
  const env = {...process.env, METIS_API_ORIGIN: "http://127.0.0.1:" + server.address().port,
    METIS_LIBRARY_ID: scope, METIS_TOKEN: editor.token, METIS_SMOKE_OWNER: owner, METIS_SMOKE_PDF: pdf,
    METIS_SMOKE_DIGEST: createHash("sha256").update(await readFile(pdf)).digest("hex"),
    METIS_SMOKE_OPERATIONS: String(operations.length), METIS_SMOKE_MCP: publicOrigin + "/v1/libraries/" + scope + "/mcp"};

  const npmFile = process.env.npm_execpath;
  const tarball = local("../build/sdks/metis-reference-client-" + version + ".tgz");
  const wheel = local("../build/sdks/metis_client-" + version + "-py3-none-any.whl");
  await writeFile(join(consumer, "package.json"), JSON.stringify({private: true}));
  await cp(local("./typescript/smoke.mts"), join(consumer, "smoke.mts"));
  await exec(process.execPath, [npmFile, "install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {cwd: consumer});
  await exec(process.execPath, [local("../node_modules/typescript/bin/tsc"), "--strict", "--module", "NodeNext", "--target", "ES2022", "smoke.mts"],
    {cwd: consumer}).catch(error => { throw new Error(error.stdout || error.message); });

  const cliEntry = join(consumer, "node_modules", "@metis-reference", "client", "bin", "metis.mjs");
  const cli = (...args) => exec(process.execPath, [cliEntry, ...args], {env});
  const listed = (await cli("--list")).stdout.trim().split("\n").map(line => line.split("\t")[0]);
  assert.deepEqual(listed.sort(), operations.sort());
  const data = join(consumer, "reference.json");
  await writeFile(data, JSON.stringify({type: "book", title: "SDK contract reference", DOI: "10.5100/sdk"}));
  const captureKey = randomUUID();
  const capture = await cli("captureReference", "--header", "Idempotency-Key=" + captureKey, "--json", data);
  const firstChange = JSON.parse(capture.stdout);
  env.METIS_SMOKE_ITEM = firstChange.id;
  env.METIS_SMOKE_RECEIPT = captureKey;
  const recovered = await cli("getWriteReceipt", "--path", "idempotencyKey=" + captureKey);
  assert.deepEqual(JSON.parse(recovered.stdout), firstChange);
  const replay = await cli("listChanges", "--query", "after=0", "--query", "through=" + firstChange.cursor);
  assert.deepEqual(JSON.parse(replay.stdout), {through: firstChange.cursor, next: null, changes: [firstChange]});
  const follow = await cli("listChanges", "--query", "after=0", "--query", "wait=1");
  assert.deepEqual(JSON.parse(follow.stdout), {changes: [firstChange]});
  const discovered = await cli("discoverReferences", "--query", "doi=10.5100/sdk");
  const [candidate] = JSON.parse(discovered.stdout).results;
  env.METIS_SMOKE_CANDIDATE = JSON.stringify(candidate);
  await writeFile(data, env.METIS_SMOKE_CANDIDATE);
  const offerReceipt = await cli("saveDiscoveryResult", "--header", "Idempotency-Key=" + randomUUID(), "--json", data);
  assert.equal(JSON.parse(offerReceipt.stdout).id, env.METIS_SMOKE_ITEM);
  env.METIS_SMOKE_ALIAS = randomUUID();
  await library.importReferencePackage(randomUUID(), "d".repeat(64), {...candidate.data, id: env.METIS_SMOKE_ALIAS}, []);
  const ris = join(consumer, "sample.ris");
  await writeFile(ris, "TY  - BOOK\nTI  - CLI bibliography sample\nER  - \n");
  const converted = await cli("parseBibliographyText", "--path", "format=ris", "--input", ris);
  assert.equal(JSON.parse(converted.stdout).items[0].title, "CLI bibliography sample");
  const policy = {inference: "local", externalDiscovery: false, dailyRequests: 0};
  const policyFile = join(consumer, "research-policy.json");
  await writeFile(policyFile, JSON.stringify(policy));
  const saved = await exec(process.execPath, [cliEntry, "setResearchPolicy", "--header", "Idempotency-Key=" + randomUUID(),
    "--json", policyFile], {env: {...env, METIS_TOKEN: owner}});
  assert.deepEqual(JSON.parse(saved.stdout).policy, policy);
  const webhooks = await exec(process.execPath, [cliEntry, "listResearchWebhooks"], {env: {...env, METIS_TOKEN: owner}});
  assert.deepEqual(JSON.parse(webhooks.stdout), {webhooks: []});
  const pdfCaptureKey = randomUUID();
  const pdfCapture = await library.capture(pdfCaptureKey,
    {type: "book", title: "Earlier PDF capture", URL: "https://publisher.example.org/archived-sdk"},
    {id: editor.id, role: "editor"});
  await library.markDuplicate(pdfCapture.id, randomUUID(), {baseRevision: pdfCapture.revision, target: firstChange.id,
    targetRevision: (await library.get(firstChange.id)).revision});
  const attachmentKey = randomUUID();
  env.METIS_SMOKE_PDF_RECEIPT = attachmentKey;
  const capturedAttachment = await cli("attachCapturedPdf", "--path", "receiptId=" + pdfCaptureKey,
    "--path", "sha256=" + env.METIS_SMOKE_DIGEST, "--header", "Idempotency-Key=" + attachmentKey,
    "--header", "X-Metis-Filename=Agent%20copy.pdf", "--input", pdf);
  const captureUpload = JSON.parse(capturedAttachment.stdout);
  assert.deepEqual([captureUpload.id, captureUpload.attachmentItem, captureUpload.attached], [pdfCapture.id, firstChange.id, true]);
  const attached = await cli("attachPdf", "--path", "id=" + env.METIS_SMOKE_ITEM,
    "--path", "sha256=" + env.METIS_SMOKE_DIGEST, "--header", "Idempotency-Key=" + randomUUID(),
    "--header", "X-Metis-Filename=Agent%20copy.pdf", "--input", pdf);
  assert.equal(JSON.parse(attached.stdout).attached, false);
  const importedPdf = randomUUID();
  const pdfImport = await cli("importPdf", "--path", "id=" + importedPdf, "--path", "sha256=" + env.METIS_SMOKE_DIGEST,
    "--header", "Idempotency-Key=" + randomUUID(), "--header", "X-Metis-Filename=CLI%20import.pdf", "--input", pdf);
  assert.equal(JSON.parse(pdfImport.stdout).id, importedPdf);
  assert.equal((await library.get(importedPdf)).data.title, "CLI import");
  const reuseBody = join(consumer, "reuse.json");
  const size = (await readFile(pdf)).length;
  await writeFile(reuseBody, JSON.stringify({size}));
  const reuse = await cli("reuseBlob", "--path", "sha256=" + env.METIS_SMOKE_DIGEST, "--json", reuseBody);
  assert.deepEqual(JSON.parse(reuse.stdout), {digest: env.METIS_SMOKE_DIGEST, size, reused: true});
  const annotation = join(consumer, "annotation.json");
  await writeFile(annotation, JSON.stringify({baseRevision: 0, attachment: env.METIS_SMOKE_DIGEST,
    page: 1, kind: "page-note", comment: "Portable CLI annotation"}));
  await cli("writeAnnotation", "--path", "id=" + env.METIS_SMOKE_ITEM, "--path", "annotation=" + randomUUID(),
    "--header", "Idempotency-Key=" + randomUUID(), "--json", annotation);
  const {data: savedReference, revision} = await library.get(env.METIS_SMOKE_ITEM);
  const archivedAnnotation = {id: randomUUID(), type: 2, comment: "Imported through the CLI", position: '{"pageIndex":0}'};
  await library.patch(env.METIS_SMOKE_ITEM, randomUUID(), revision, {zotero: {origin: randomUUID(), library: 1, key: "SDKREF01"},
    attachments: savedReference.attachments.map(file => ({...file, annotations: [archivedAnnotation]}))});
  env.METIS_SMOKE_ZOTERO_LINK = "zotero://select/library/items/SDKREF01";
  const zotero = await cli("resolveZoteroLink", "--query", "url=" + env.METIS_SMOKE_ZOTERO_LINK);
  assert.deepEqual(JSON.parse(zotero.stdout), {library: scope, reference: env.METIS_SMOKE_ITEM});
  env.METIS_SMOKE_ZOTERO_RECEIPT = randomUUID();
  const shared = await cli("importZoteroAnnotations", "--path", "id=" + env.METIS_SMOKE_ITEM,
    "--header", "Idempotency-Key=" + env.METIS_SMOKE_ZOTERO_RECEIPT);
  assert.equal(JSON.parse(shared.stdout).addedAnnotations, 1);
  const referencePackage = join(consumer, "reference.zip");
  await cli("exportReferencePackage", "--path", "id=" + env.METIS_SMOKE_ITEM, "--query", "annotations=true",
    "--query", "archivedPdfs=true", "--output", referencePackage);
  env.METIS_SMOKE_PACKAGE_RECEIPT = randomUUID();
  const imported = await cli("importReferencePackage", "--header", "Idempotency-Key=" + env.METIS_SMOKE_PACKAGE_RECEIPT,
    "--input", referencePackage);
  const receipt = JSON.parse(imported.stdout);
  assert.deepEqual([receipt.addedFiles, receipt.addedAnnotations, receipt.existingAnnotations], [0, 0, 2]);
  const source = {itemId: env.METIS_SMOKE_ITEM, sha256: env.METIS_SMOKE_DIGEST};
  const extraction = await library.jobs.submit(randomUUID(), {mode: "extract", sources: [{...source, pageRange: {from: 1, to: 2}}]});
  const deadline = Date.now() + 15000;
  let completed;
  do {
    await delay(150);
    completed = await library.jobs.job(extraction.id, {includePageText: false});
  } while (["queued", "running"].includes(completed.state) && Date.now() < deadline);
  assert.equal(completed.state, "succeeded", completed.error);
  env.METIS_SMOKE_EXTRACT_JOB = extraction.id;
  const controlKey = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const cancelled = await cli("cancelResearchJob", "--path", "id=" + extraction.id,
      "--header", "Idempotency-Key=" + controlKey);
    assert.equal(JSON.parse(cancelled.stdout).state, "succeeded");
  }
  const firstPage = await cli("listExtractedResearchPages", "--path", "id=" + extraction.id);
  assert.equal(JSON.parse(firstPage.stdout).next, 1);
  const quote = "An OCR excerpt";
  const evidence = {...source, page: 1, method: "ocr", start: 0, end: quote.length, quote, ocrRects: [[10, 20, 80, 32]]};
  const note = await library.annotations.saveResearchEvidence({id: randomUUID(), state: "succeeded", input: {sources: [source]},
    result: {findings: [{claim: "Scan evidence", evidence: [evidence]}]}}, randomUUID(),
    {findingIndex: 0, evidenceIndex: 0}, undefined, async () => {});
  env.METIS_SMOKE_OCR_NOTE = note.id;
  const watchAfter = String(BigInt(firstChange.cursor) - 1n);
  const watched = (await library.changes(watchAfter)).slice(0, 2);
  assert.equal(watched.length, 2);
  const watchEnv = {...env, METIS_SMOKE_AFTER: watchAfter, METIS_SMOKE_WATCHED: JSON.stringify(watched.map(receipt => receipt.cursor))};
  const pythonEdge = await changeEdge(t, env);
  await exec("uv", ["run", "--no-project", "--with", wheel, "python", local("./python/smoke.py")],
    {env: {...watchEnv, METIS_SMOKE_WATCH_ORIGIN: pythonEdge.origin}, cwd: consumer});
  pythonEdge.verified(watchAfter, firstChange.cursor);
  const typescriptEdge = await changeEdge(t, env);
  await exec(process.execPath, [join(consumer, "smoke.mjs")],
    {env: {...watchEnv, METIS_SMOKE_WATCH_ORIGIN: typescriptEdge.origin}, cwd: consumer});
  typescriptEdge.verified(watchAfter, firstChange.cursor);

  const cliEdge = await changeEdge(t, env);
  const follower = spawn(process.execPath, [cliEntry, "listChanges", "--follow", "--query", "after=" + watchAfter, "--query", "wait=1"],
    {env: {...env, METIS_API_ORIGIN: cliEdge.origin}, stdio: ["ignore", "pipe", "inherit"]});
  const exited = once(follower, "exit");
  const lines = createInterface({input: follower.stdout});
  const receipts = [];
  try {
    for await (const line of lines) {
      receipts.push(JSON.parse(line));
      if (receipts.length === watched.length) break;
    }
  } finally { follower.kill("SIGINT"); }
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(receipts, watched);
  cliEdge.verified(watchAfter, firstChange.cursor);
  const {data: updated} = await library.get(env.METIS_SMOKE_ITEM);
  assert.equal(updated.publisher, "Verified publisher");
  assert.deepEqual(updated.attachments.map(file => file.name), ["Agent copy.pdf"]);
});
