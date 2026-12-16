import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {EventEmitter, once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import * as Y from "yjs";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";
import {metisApi} from "./api.mjs";

const entry = fileURLToPath(new URL("./stdio.mjs", import.meta.url));

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("Metis MCP connects over stdio with role-scoped tools and solves a research workflow", {timeout: 60000}, async t => {
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-agent-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const doi = "10.5100/agent";
  const server = api(library, scope, token, root, null, async params => ({
    source: "crossref", results: [{data: {type: "book", title: "Coastal atlas", DOI: params.get("doi") ?? doi},
      evidence: {provider: "Crossref", url: "https://api.crossref.org/works/" + encodeURIComponent(params.get("doi") ?? doi)}}]
  }));
  const researchReads = [];
  server.prependListener("request", req => {
    if (req.method === "GET" && req.url.startsWith(`/v1/libraries/${scope}/jobs/`)) researchReads.push(req.url);
  });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await server.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  const origin = await listen(server);
  const editor = await library.members.issue({name: "Research agent", role: "editor"});
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Capture only", role: "capture"});

  async function connect(credential, mode) {
    const client = new Client({name: "metis-test", version: "1.0.0"}, {versionNegotiation: {mode}});
    clients.push(client);
    await client.connect(new StdioClientTransport({command: process.execPath, args: [entry], env: {
      METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: scope, METIS_TOKEN: credential
    }}));
    assert.equal(client.getServerVersion().name, "metis");
    assert.equal(Boolean(client.getDiscoverResult()), mode === "modern");
    return client;
  }
  const [writer, reviewer, capturer] = await Promise.all([
    connect(editor.token, "modern"), connect(reader.token, "legacy"), connect(capture.token, "legacy")
  ]);
  const writerTools = new Map((await writer.listTools()).tools.map(tool => [tool.name, tool]));
  assert.equal(writerTools.get("search_references").annotations.readOnlyHint, true);
  assert.equal(writerTools.get("edit_reference").annotations.destructiveHint, true);
  assert.equal(writerTools.get("archive_duplicate").annotations.destructiveHint, true);
  assert.equal(writerTools.get("set_reference_trash").annotations.idempotentHint, true);
  assert.equal(writerTools.get("retry_research_job").annotations.idempotentHint, false);
  assert.equal(writerTools.get("start_research").inputSchema.type, "object");
  const readerTools = (await reviewer.listTools()).tools;
  assert.ok(readerTools.every(tool => tool.annotations.readOnlyHint));
  assert.ok(readerTools.some(tool => tool.name === "render_citations"));
  assert.ok(readerTools.some(tool => tool.name === "list_duplicate_group_references"));
  assert.ok(readerTools.every(tool => tool.name !== "get_write_receipt"));
  const captureTools = (await capturer.listTools()).tools.map(tool => tool.name);
  assert.ok(captureTools.includes("capture_reference"));
  assert.ok(captureTools.includes("attach_pdf"));
  assert.ok(!captureTools.includes("search_references") && !captureTools.includes("get_reference"));
  assert.ok(!captureTools.includes("resolve_zotero_link"));

  async function call(client, name, args = {}) {
    const response = await client.callTool({name, arguments: args});
    assert.ok(!response.isError, JSON.stringify(response.content));
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    return response.structuredContent;
  }
  assert.equal((await call(reviewer, "library_info")).session.role, "reader");
  const {results: [candidate]} = await call(reviewer, "find_sources", {q: "coastal"});
  const key = randomUUID();
  const received = await call(capturer, "capture_reference", {data: candidate.data, idempotencyKey: key});
  assert.deepEqual(await call(capturer, "capture_reference", {data: candidate.data, idempotencyKey: key}), received);
  assert.deepEqual(await call(capturer, "get_write_receipt", {idempotencyKey: key}), received);
  assert.deepEqual((await call(reviewer, "search_references", {q: "Coastal atlas"})).items.map(row => row.id), [received.id]);
  const save = {candidate, idempotencyKey: randomUUID()};
  const recorded = await call(writer, "save_discovery_result", save);
  assert.equal(recorded.id, received.id);
  assert.deepEqual(await call(writer, "save_discovery_result", save), recorded);
  assert.deepEqual(await call(writer, "get_write_receipt", {idempotencyKey: save.idempotencyKey}), recorded);
  const privateReceipt = await capturer.callTool({name: "get_write_receipt", arguments: {idempotencyKey: save.idempotencyKey}});
  assert.equal(JSON.parse(privateReceipt.content[0].text).status, 404);
  assert.deepEqual((await call(reviewer, "get_reference", {id: received.id})).data.catalogueEvidence, {doi, sources: [candidate.evidence]});

  const bytes = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const attachment = {captureReceiptId: key, idempotencyKey: randomUUID(), base64: bytes.toString("base64"),
    filename: "Überblick.pdf"};
  const stored = await call(capturer, "attach_pdf", attachment);
  assert.deepEqual({id: stored.id, sha256: stored.sha256, attached: stored.attached}, {id: received.id, sha256, attached: true});
  assert.deepEqual(await call(capturer, "attach_pdf", attachment), stored);
  assert.deepEqual((await call(reviewer, "get_reference", {id: received.id})).data.attachments.map(({name, size}) => ({name, size})),
    [{name: attachment.filename, size: bytes.length}]);
  const wrongOwner = await writer.callTool({name: "attach_pdf", arguments: {...attachment, idempotencyKey: randomUUID()}});
  assert.equal(JSON.parse(wrongOwner.content[0].text).status, 404);
  for (const [base64, status] of [["JVBERi0=\n", 400], [Buffer.from("Plain text").toString("base64"), 422]]) {
    const invalid = await capturer.callTool({name: "attach_pdf", arguments: {...attachment, base64, idempotencyKey: randomUUID()}});
    assert.equal(invalid.isError, true);
    assert.equal(JSON.parse(invalid.content[0].text).status, status);
  }
  const record = {id, data: {type: "book", title: "Reading copy", publisher: "Field Society",
    zotero: {origin: randomUUID(), library: 1, key: "AGENT001"}}, idempotencyKey: randomUUID()};
  assert.equal((await call(writer, "create_reference", record)).revision, 1);
  assert.deepEqual(await call(reviewer, "resolve_zotero_link", {url: "zotero://select/library/items/AGENT001"}), {library: scope, reference: id});
  const edit = {id, baseRevision: 1, fields: {title: "Reviewed reading copy"}, idempotencyKey: randomUUID()};
  const saved = await call(writer, "edit_reference", edit);
  assert.deepEqual(await call(writer, "edit_reference", edit), saved);
  const collision = await writer.callTool({name: "edit_reference", arguments: {
    ...edit, fields: {title: "Conflicting title"}, idempotencyKey: randomUUID()
  }});
  const error = JSON.parse(collision.content[0].text);
  assert.equal(collision.isError, true);
  assert.equal(error.status, 409);
  assert.equal(error.details.fields[0].remote, edit.fields.title);
  assert.equal((await call(reviewer, "get_reference", {id})).data.title, edit.fields.title);
  assert.ok((await call(reviewer, "list_library_changes")).changes.some(change => change.cursor === saved.cursor));

  const collection = randomUUID();
  await library.collections.put(collection, randomUUID(), {name: "Reading", baseRevision: 0});
  await call(writer, "add_reference_to_collection", {collection, id, idempotencyKey: randomUUID()});
  assert.equal((await call(reviewer, "list_collections")).collections[0].id, collection);
  assert.equal((await call(reviewer, "search_references", {collection})).items[0].id, id);
  const doc = new Y.Doc(), written = "x".repeat(15999) + "🐇 Evidence in the note";
  doc.getText("body").insert(0, written);
  await library.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(doc)));
  const seen = Y.encodeStateVector(doc), offline = "A collaborator edited offline.\n";
  doc.getText("body").insert(0, offline);
  const pending = Buffer.from(Y.encodeStateAsUpdate(doc, seen));
  doc.destroy();
  const first = await call(reviewer, "read_shared_note", {id});
  assert.equal(first.next, 15999);
  const rest = await call(reviewer, "read_shared_note", {id, after: first.next, atRevision: first.revision});
  assert.equal(first.text + rest.text, written);
  assert.equal(rest.next, null);
  const text = "\nAn agent added a finding.";
  const append = {id, text, idempotencyKey: randomUUID()};
  const [added, repeated] = await Promise.all([call(writer, "append_shared_note", append), call(writer, "append_shared_note", append)]);
  assert.deepEqual(added, repeated);
  assert.equal(added.kind, "note-append");
  await library.mergeNote(id, pending);
  const changed = await call(reviewer, "read_shared_note", {id, sinceRevision: first.revision});
  assert.ok(changed.revision > first.revision && changed.text.startsWith(offline));
  const stalePage = await reviewer.callTool({name: "read_shared_note", arguments: {id, after: first.next, atRevision: first.revision}});
  assert.equal(stalePage.isError, true);
  assert.deepEqual(JSON.parse(stalePage.content[0].text), {error: "The shared note changed. Restart with the first page.",
    status: 409, details: {revision: changed.revision}});
  assert.deepEqual(await call(reviewer, "read_shared_note", {id, sinceRevision: changed.revision}),
    {id, revision: changed.revision, unchanged: true});
  assert.deepEqual(await call(reviewer, "read_shared_note", {id, sinceRevision: changed.revision + 1}), changed);
  let note = "", after = 0;
  do {
    const segment = await call(reviewer, "read_shared_note", {id, after, atRevision: changed.revision});
    note += segment.text;
    after = segment.next;
  } while (after !== null);
  assert.equal(note, offline + written + text);
  assert.equal((await call(reviewer, "list_library_changes")).changes.filter(change => change.cursor === added.cursor).length, 1);

  const citation = await call(reviewer, "render_citations", {clusters: [{id: "quote", references: [{id, locator: "4"}]}]});
  assert.ok(citation.marker.startsWith("[[METIS-CITES/"));
  assert.match(citation.bibliography[0], /Reviewed reading copy/);
  const links = await call(reviewer, "relink_citations", {markers: [citation.marker]});
  assert.equal(links.sources[0].itemId, id);

  const jobId = randomUUID();
  const job = await call(writer, "start_research", {mode: "extract", resolveMovedSources: true,
    sources: [{itemId: stored.id, sha256: stored.sha256, pageRange: {from: 1, to: 2}}], idempotencyKey: jobId});
  assert.equal(job.id, jobId);
  assert.equal(job.input.resolveMovedSources, true);
  const deadline = Date.now() + 15000;
  let completed;
  do {
    await sleep(150);
    completed = await call(reviewer, "get_research_job", {id: jobId});
  } while (["queued", "running"].includes(completed.state) && Date.now() < deadline);
  assert.equal(completed.state, "succeeded", completed.error);
  assert.equal(completed.result.sources[0].pages, 2);
  const control = {id: jobId, idempotencyKey: randomUUID()};
  assert.equal((await call(writer, "cancel_research_job", control)).state, "succeeded");
  assert.equal((await call(writer, "cancel_research_job", control)).state, "succeeded");
  const noOpReceipts = (await call(reviewer, "list_library_changes")).changes
    .filter(change => change.kind === "research-job-control" && change.id === jobId);
  assert.equal(noOpReceipts.length, 1);
  assert.equal(noOpReceipts[0].action, "cancel");
  const reused = await writer.callTool({name: "retry_research_job", arguments: control});
  assert.equal(reused.isError, true);
  assert.equal(JSON.parse(reused.content[0].text).status, 409);
  const extracted = await call(reviewer, "read_extracted_pages", {id: jobId});
  assert.equal(extracted.pages[0].page, 1);
  assert.equal(extracted.next, 1);
  const page = await call(reviewer, "read_extracted_pages", {id: jobId, after: extracted.next});
  assert.equal(page.pages[0].page, 2);
  assert.equal(page.next, null);
  const readPath = `/v1/libraries/${scope}/jobs/${jobId}`;
  assert.ok(researchReads.includes(readPath + "?includePageText=false"));
  assert.ok(researchReads.includes(readPath + "/pages?sourceIndex=0&after=1&limit=1"));
  assert.ok(!researchReads.includes(readPath));
  const matches = await call(reviewer, "search_pdf_text", {q: "Alice"});
  assert.ok(matches.hits.some(match => match.itemId === stored.id && match.sha256 === sha256));
  const anchor = {id: stored.id, attachment: sha256, page: 1};
  const noteInput = {...anchor, annotationId: randomUUID(), baseRevision: 0, idempotencyKey: randomUUID(),
    content: {kind: "page-note", comment: "Read this page first"}};
  const writtenNote = await call(writer, "write_page_annotation", noteInput);
  assert.equal(writtenNote.revision, 1);
  assert.deepEqual(await call(writer, "write_page_annotation", noteInput), writtenNote);
  const annotated = await call(reviewer, "list_page_annotations", anchor);
  assert.equal(annotated.annotations[0].id, noteInput.annotationId);
  assert.equal(annotated.annotations[0].comment, noteInput.content.comment);
  const updatedNote = {...noteInput, baseRevision: annotated.annotations[0].revision, idempotencyKey: randomUUID(),
    content: {...noteInput.content, comment: "Start here for the revised finding"}};
  assert.equal((await call(writer, "write_page_annotation", updatedNote)).revision, 2);
  const staleNote = await writer.callTool({name: "write_page_annotation", arguments: {...updatedNote, idempotencyKey: randomUUID()}});
  assert.equal(staleNote.isError, true);
  const noteConflict = JSON.parse(staleNote.content[0].text);
  assert.equal(noteConflict.status, 409);
  assert.equal(noteConflict.details.current.comment, updatedNote.content.comment);
  assert.equal((await call(reviewer, "list_library_changes")).changes.filter(change => change.cursor === writtenNote.cursor).length, 1);
  assert.ok((await call(reviewer, "list_research_jobs")).jobs.some(job => job.id === jobId));
  await library.members.revoke(reader.id);
  const revoked = await reviewer.callTool({name: "get_reference", arguments: {id}});
  assert.equal(revoked.isError, true);
  assert.equal(JSON.parse(revoked.content[0].text).status, 401);
});

test("stdio subscriptions follow live changes and catch up after the local API restarts", {timeout: 30_000}, async t => {
  const scope = randomUUID(), owner = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-agent-live-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await library.members.issue({name: "Live collaborator", role: "reader"});
  const clients = [], sockets = new Set();
  const notices = new EventEmitter();
  let server;
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await server?.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  async function start(port = 0) {
    server = api(library, scope, owner, root, null, null);
    server.on("upgrade", (_req, socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    return server.address().port;
  }
  const port = await start();
  async function connect(mode) {
    const client = new Client({name: "metis-stdio-subscriptions", version: "1.0.0"}, {versionNegotiation: {mode}});
    clients.push(client);
    client.setNotificationHandler("notifications/resources/updated", ({params}) => notices.emit(mode, params.uri));
    await client.connect(new StdioClientTransport({command: process.execPath, args: [entry], env: {
      METIS_API_ORIGIN: "http://127.0.0.1:" + port, METIS_LIBRARY_ID: scope, METIS_TOKEN: reader.token
    }}));
    return client;
  }
  const [modern, legacy] = await Promise.all([connect("modern"), connect("legacy")]);
  const {resources: [{uri}]} = await modern.listResources();
  assert.equal(uri, "metis://libraries/" + scope + "/changes");
  const {cursor} = JSON.parse((await legacy.readResource({uri})).contents[0].text);
  assert.equal(cursor, await library.changeCursor());
  const foreign = "metis://libraries/" + randomUUID() + "/changes";
  await assert.rejects(legacy.subscribeResource({uri: foreign}), /resource.*not found/i);
  const nextUpdates = () => Promise.all(["modern", "legacy"].map(mode => once(notices, mode, {signal: AbortSignal.timeout(7000)})));
  let updates = nextUpdates();
  const subscription = await modern.listen({resourceSubscriptions: [uri, foreign]});
  assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, [uri]);
  await legacy.subscribeResource({uri});
  assert.deepEqual(await updates, [[uri], [uri]]);
  assert.equal(sockets.size, 2);

  updates = nextUpdates();
  const first = await library.put(randomUUID(), randomUUID(), 0, {type: "book", title: "While connected"});
  assert.deepEqual(await updates, [[uri], [uri]]);
  await server.shutdown();
  updates = nextUpdates();
  const second = await library.put(randomUUID(), randomUUID(), 0, {type: "book", title: "During restart"});
  await start(port);
  assert.deepEqual(await updates, [[uri], [uri]]);
  for (const client of clients) {
    const {structuredContent: {changes}} = await client.callTool({name: "list_library_changes", arguments: {after: cursor}});
    assert.deepEqual(changes, [first, second]);
    const bounded = await client.callTool({name: "list_library_changes", arguments: {after: cursor, through: first.cursor}});
    assert.deepEqual(bounded.structuredContent, {through: first.cursor, next: null, changes: [first]});
  }
  await subscription.close();
  await legacy.unsubscribeResource({uri});
  const deadline = Date.now() + 5000;
  while (sockets.size && Date.now() < deadline) await sleep(50);
  assert.equal(sockets.size, 0);

  const [revoked] = await Promise.all([modern.listen({resourceSubscriptions: [uri]}),
    once(notices, "modern", {signal: AbortSignal.timeout(7000)})]);
  await library.members.revoke(reader.id);
  assert.equal(await Promise.race([revoked.closed, sleep(6000, "timeout", {ref: false})]), "graceful");
});

test("Metis MCP keeps a bearer credential on the configured origin", async t => {
  const METIS_LIBRARY_ID = randomUUID(), METIS_TOKEN = randomUUID();
  assert.throws(() => metisApi({METIS_LIBRARY_ID, METIS_TOKEN, METIS_API_ORIGIN: "http://metis.example.org"}), /HTTPS/);
  assert.throws(() => metisApi({METIS_LIBRARY_ID, METIS_TOKEN, METIS_API_ORIGIN: "https://metis.example.org/path"}), /origin/);
  let leaks = 0;
  const destination = createServer((_req, res) => { leaks++; res.end(); });
  const other = await listen(destination);
  const source = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + METIS_TOKEN);
    res.writeHead(302, {location: other}).end();
  });
  const METIS_API_ORIGIN = await listen(source);
  t.after(() => Promise.all([source, destination].map(server => new Promise(resolve => server.close(resolve)))));
  const request = metisApi({METIS_LIBRARY_ID, METIS_TOKEN, METIS_API_ORIGIN});
  await assert.rejects(request("/session"), error => !error.message.includes(METIS_TOKEN));
  assert.equal(leaks, 0);
});
