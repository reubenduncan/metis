import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer, request} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {openHosted} from "../service/hosted.mjs";
import {liveAdmission} from "../service/live-admission.mjs";
import {apiServer} from "../service/server.mjs";
import {mcpOrigin} from "./http.mjs";

test("a disconnected MCP listener retains its pending admission slot until authentication finishes", {timeout: 10000}, async t => {
  const scope = randomUUID(), token = randomBytes(32).toString("hex");
  const entered = Promise.withResolvers(), blocked = Promise.withResolvers();
  let lookups = 0;
  const live = liveAdmission({gateway: 2, pending: 1, library: 1});
  const agentOrigin = mcpOrigin("http://127.0.0.1");
  const server = apiServer(async () => {
    lookups++;
    entered.resolve();
    return blocked.promise;
  }, {ready: async () => true, provider: null, discover: null, live, agentOrigin});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { blocked.resolve(null); await server.shutdown(); });

  function listen() {
    const path = `/v1/libraries/${scope}/mcp`;
    const req = request({hostname: "127.0.0.1", port: server.address().port, path, method: "POST", headers: {
      host: agentOrigin.host, authorization: "Bearer " + token, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-method": "subscriptions/listen", "mcp-protocol-version": "2026-07-28"
    }});
    req.end(JSON.stringify({jsonrpc: "2.0", id: 1, method: "subscriptions/listen",
      params: {notifications: {resourceSubscriptions: [`metis://libraries/${scope}/changes`]}}}));
    return req;
  }
  async function waitForSlots(open, pending) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const state = live.snapshot();
      if (state.open === open && state.pending === pending) return;
      await delay(20);
    }
    assert.fail("Live admission slots did not settle");
  }

  const disconnected = listen();
  const ended = once(disconnected, "error");
  await entered.promise;
  disconnected.destroy();
  await ended;
  await waitForSlots(0, 1);
  const [refused] = await once(listen(), "response");
  refused.resume();
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers["retry-after"], "1");
  assert.equal(lookups, 1);
  blocked.resolve(null);
  await waitForSlots(0, 0);
  const [denied] = await once(listen(), "response");
  denied.resume();
  assert.equal(denied.statusCode, 401);
  await waitForSlots(0, 0);
  assert.equal(lookups, 2);
});

test("hosted MCP authenticates each request and works across gateway replicas in both protocol versions", {timeout: 30000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-mcp-http-"));
  const topology = join(root, "topology.json");
  const database = process.env.DATABASE_URL;
  const env = {DIRECTORY: database, WEST: database, EAST: process.env.RESTORE_DATABASE_URL ?? database};
  const shardNames = ["west", "east"].map(name => "mcp-" + name + "-" + randomUUID().slice(0, 8));
  await writeFile(topology, JSON.stringify({directoryEnv: "DIRECTORY", shards: shardNames.map((id, i) => ({
    id, region: i === 0 ? "west" : "east", databaseEnv: i === 0 ? "WEST" : "EAST", blobRoot: join(root, id)
  }))}));
  const state = await openHosted(topology, env);
  const replicas = [], clients = [], browsers = [];
  let nextReplica = 0;
  const edge = createServer((req, res) => {
    const active = replicas.filter(({server}) => server.listening);
    const {server} = active[nextReplica++ % active.length];
    const upstream = request({hostname: "127.0.0.1", port: server.address().port, path: req.url,
      method: req.method, headers: req.headers}, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
  t.after(async () => {
    for (const browser of browsers) browser.terminate();
    await Promise.allSettled(clients.map(client => client.close()));
    await new Promise(resolve => edge.close(resolve));
    await Promise.all(replicas.map(async ({server, hosted}) => { await server.shutdown(); await hosted.close(); }));
    await state.close();
    await rm(root, {recursive: true, force: true});
  });
  await state.migrate();
  const scopes = await Promise.all(shardNames.map(async shard => {
    const id = randomUUID(), token = randomBytes(32).toString("hex");
    await state.provision(id, shard, token);
    return {id, token};
  }));
  const [main, other] = scopes;
  const {library} = await state.resolveLibrary(main.id);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  const capture = await library.members.issue({name: "Capture only", role: "capture"});
  assert.equal(mcpOrigin(), null);
  assert.throws(() => mcpOrigin("http://research.example.test"), /HTTPS origin/);
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  const publicOrigin = mcpOrigin("http://127.0.0.1:" + edge.address().port);
  for (const region of ["atlantic", "pacific"]) {
    const hosted = await openHosted(topology, env);
    const live = liveAdmission({gateway: 2, pending: 1, library: 1});
    const server = apiServer(hosted.resolveLibrary, {ready: hosted.ready,
      provider: {url: new URL("http://127.0.0.1:1/chat"), model: "queued-only"}, discover: null, translate: null,
      agentOrigin: publicOrigin, region, live});
    replicas.push({hosted, server, live});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const endpoint = scope => new URL("/v1/libraries/" + scope + "/mcp", publicOrigin);
  const receipts = [];
  const rejected = [];
  async function throughEdge(input, init) {
    const method = new Headers(init?.headers).get("mcp-method");
    const timeout = AbortSignal.timeout(method === "subscriptions/listen" ? 20_000 : 5000);
    const response = await fetch(input, {...init, signal: init?.signal
      ? AbortSignal.any([init.signal, timeout]) : timeout});
    assert.equal(response.headers.get("mcp-session-id"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    receipts.push(response.headers.get("x-metis-gateway-region"));
    if (response.status === 429) rejected.push(response.headers.get("retry-after"));
    return response;
  }
  async function connect(scope, token, mode) {
    const client = new Client({name: "metis-http-test", version: "1.0.0"}, {versionNegotiation: {mode}});
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint(scope), {fetch: throughEdge,
      requestInit: {headers: {authorization: "Bearer " + token}}}));
    assert.equal(client.getServerVersion().name, "metis");
    assert.equal(Boolean(client.getDiscoverResult()), mode === "modern");
    return client;
  }
  async function call(client, name, args = {}) {
    const result = await client.callTool({name, arguments: args});
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  async function noteWaitsOpen(replica, expected) {
    const deadline = performance.now() + 2000;
    while (replicas[replica].live.snapshot().noteWaits.open !== expected) {
      assert.ok(performance.now() < deadline, `Expected ${expected} active MCP note waits on gateway ${replica}`);
      await delay(10);
    }
  }
  async function openBrowser() {
    const socket = new WebSocket(`ws://127.0.0.1:${replicas[0].server.address().port}/v1/libraries/${main.id}/events`);
    browsers.push(socket);
    const message = once(socket, "message");
    const closed = once(socket, "close");
    await once(socket, "open");
    socket.send(JSON.stringify({type: "auth", token: reader.token}));
    return {socket, message, closed};
  }
  const [writer, viewer, capturer, isolated, subscriber] = await Promise.all([
    connect(main.id, editor.token, "modern"), connect(main.id, reader.token, "legacy"),
    connect(main.id, capture.token, "modern"), connect(other.id, other.token, "modern"),
    connect(main.id, reader.token, "modern")
  ]);
  assert.equal((await call(viewer, "library_info")).session.mcpEndpoint, endpoint(main.id).href);
  const readTools = (await viewer.listTools()).tools;
  assert.ok(readTools.some(tool => tool.name === "read_shared_note"));
  assert.ok(readTools.every(tool => tool.annotations.readOnlyHint));
  assert.deepEqual((await capturer.listTools()).tools.map(tool => tool.name), ["get_write_receipt", "capture_reference", "attach_pdf"]);
  const {resources: [{uri}]} = await subscriber.listResources();
  const {resources: [{uri: foreignUri}]} = await isolated.listResources();
  assert.equal(uri, "metis://libraries/" + main.id + "/changes");
  assert.equal(subscriber.getServerCapabilities().resources.subscribe, true);
  assert.notEqual(viewer.getServerCapabilities().resources.subscribe, true);
  assert.equal(capturer.getServerCapabilities().resources, undefined);
  const head = JSON.parse((await subscriber.readResource({uri})).contents[0].text).cursor;
  const notification = Promise.withResolvers();
  subscriber.setNotificationHandler("notifications/resources/updated", message => notification.resolve(message.params.uri));
  const refused = await isolated.listen({resourceSubscriptions: [uri]});
  assert.equal(refused.honoredFilter.resourceSubscriptions, undefined);
  assert.equal(await refused.closed, "graceful");
  const browser = await openBrowser();
  assert.equal(JSON.parse((await browser.message)[0].toString()).type, "ready");
  nextReplica = 0;
  await assert.rejects(subscriber.listen({resourceSubscriptions: [uri]}), {status: 429});
  nextReplica = 0;
  const otherSubscription = await isolated.listen({resourceSubscriptions: [foreignUri]});
  const primaryLive = replicas[0].live;
  assert.equal(primaryLive.snapshot().websocket.open, 1);
  assert.equal(primaryLive.snapshot().mcp.open, 1);
  nextReplica = 0;
  await assert.rejects(subscriber.listen({resourceSubscriptions: [uri]}), {status: 429});
  assert.deepEqual(rejected, ["1", "1"]);
  assert.deepEqual(primaryLive.snapshot().mcp.rejected, {gateway: 1, pending: 0, library: 1});
  await otherSubscription.close();
  browser.socket.close();
  await browser.closed;
  nextReplica = 0;
  const subscription = await subscriber.listen({resourceSubscriptions: [uri, foreignUri]});
  assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, [uri]);
  const competingBrowser = await openBrowser();
  assert.equal((await competingBrowser.closed)[0], 1013);
  const item = {id: randomUUID(), idempotencyKey: randomUUID(), data: {type: "book", title: "Research through HTTP MCP",
    DOI: "10.5100/metis-agent", URL: "https://publisher.example/metis-agent"}};
  nextReplica = 1;
  const receipt = await call(writer, "create_reference", item);
  assert.equal(await Promise.race([notification.promise, delay(5000, null, {ref: false})]), uri);
  assert.deepEqual((await call(subscriber, "list_library_changes", {after: head})).changes, [receipt]);
  await subscription.close();
  assert.equal(await subscription.closed, "local");
  assert.deepEqual(await call(writer, "create_reference", item), receipt);
  const bytes = Buffer.alloc(1536 * 1024);
  bytes.write("%PDF-1.7\n");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = {itemId: item.id, base64: bytes.toString("base64"), idempotencyKey: randomUUID()};
  const attached = await call(writer, "attach_pdf", upload);
  assert.equal(attached.sha256, sha256);
  assert.equal(attached.attached, true);
  assert.deepEqual(await call(writer, "attach_pdf", upload), attached);
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: randomUUID(), attachment: sha256}),
    {id: item.id, matchedBy: "attachment", attachmentAvailable: true});
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: randomUUID(), doi: item.data.DOI}),
    {id: item.id, matchedBy: "doi"});
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: randomUUID(), type: item.data.type,
    urlDigest: createHash("sha256").update(item.data.URL).digest("hex")}), {id: item.id, matchedBy: "url"});
  const transferredId = randomUUID();
  await library.importReferencePackage(randomUUID(), "f".repeat(64), {...item.data, id: transferredId}, []);
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: transferredId}), {id: item.id, matchedBy: "alias"});
  assert.equal((await call(viewer, "get_reference", {id: item.id})).data.attachments[0].size, bytes.length);
  const extraction = await library.jobs.claim({localOnly: true});
  assert.equal(extraction.input.sources[0].sha256, sha256);
  const curatorCredit = "Curator: Ana Perez";
  const extractedText = "Tidal flood measurements from the coastal station. " + curatorCredit;
  await library.jobs.finish(extraction, {sources: [{itemId: item.id, sha256,
    pages: [{page: 1, text: extractedText, method: "text", truncated: false}]}]});
  assert.deepEqual((await call(viewer, "get_research_job", {id: extraction.id})).result.sources,
    [{itemId: item.id, sha256, sourceIndex: 0, pages: 1, firstPage: 1, lastPage: 1}]);
  assert.equal((await call(viewer, "read_extracted_pages", {id: extraction.id})).pages[0].text, extractedText);
  const indexed = {mode: "analyse", question: "What did the station measure?", sourceSearch: {query: "tidal coastal"}, idempotencyKey: randomUUID()};
  const analysis = await call(writer, "start_research", indexed);
  assert.deepEqual(analysis.input.sources.map(({itemId, sha256, matchedPage}) => ({itemId, sha256, matchedPage})),
    [{itemId: item.id, sha256, matchedPage: 1}]);
  assert.deepEqual(await call(writer, "start_research", indexed), analysis);
  assert.deepEqual(await call(viewer, "get_research_job", {id: analysis.id}), analysis);
  const noMatches = await isolated.callTool({name: "start_research", arguments: {...indexed, idempotencyKey: randomUUID()}});
  assert.equal(noMatches.isError, true);
  assert.equal(JSON.parse(noMatches.content[0].text).status, 404);
  const tooLarge = await writer.callTool({name: "attach_pdf", arguments: {...upload, idempotencyKey: randomUUID(),
    base64: Buffer.concat([bytes, Buffer.from("x")]).toString("base64")}});
  assert.equal(tooLarge.isError, true);
  assert.match(tooLarge.content[0].text, /1\.5 MiB/);
  const itemUpload = {name: "attach_pdf", arguments: {...upload, idempotencyKey: randomUUID(), base64: "JVBERi0="}};
  assert.equal((await capturer.callTool(itemUpload)).isError, true);
  await assert.rejects(viewer.callTool(itemUpload), /Tool attach_pdf not found/);
  const anchor = {id: item.id, attachment: sha256, page: 1};
  const highlight = {...anchor, annotationId: randomUUID(), baseRevision: 0, idempotencyKey: randomUUID(),
    content: {kind: "highlight", quote: "Tidal flood measurements", rects: [[10, 20, 55, 30]]}};
  const annotation = {name: "write_page_annotation", arguments: highlight};
  await assert.rejects(viewer.callTool(annotation), /Tool write_page_annotation not found/);
  const wrongLibrary = await isolated.callTool(annotation);
  assert.equal(wrongLibrary.isError, true);
  assert.equal(JSON.parse(wrongLibrary.content[0].text).status, 404);
  const highlightReceipt = await call(writer, annotation.name, highlight);
  const {annotations: [visible]} = await call(viewer, "list_page_annotations", anchor);
  assert.equal(visible.id, highlight.annotationId);
  assert.deepEqual(visible.rects, highlight.content.rects);
  const annotationLink = {id: randomUUID(), attachment: sha256, annotation: visible.id};
  assert.deepEqual(await call(viewer, "resolve_reference_link", annotationLink),
    {id: item.id, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: visible.id, page: 1}});
  assert.deepEqual((await call(viewer, "list_page_annotations", {...anchor, focus: visible.id})).focusedAnnotation, visible);
  const remove = {id: item.id, annotationId: visible.id, baseRevision: highlightReceipt.revision, idempotencyKey: randomUUID()};
  assert.equal((await call(writer, "delete_page_annotation", remove)).deleted, true);
  const gone = await viewer.callTool({name: "resolve_reference_link", arguments: annotationLink});
  assert.equal(gone.isError, true);
  assert.equal(JSON.parse(gone.content[0].text).status, 404);
  assert.deepEqual(await call(viewer, "list_page_annotations", anchor), {annotations: [], next: null});
  const researchNote = {jobId: analysis.id, findingIndex: 0, evidenceIndex: 0, idempotencyKey: randomUUID()};
  const unavailable = await writer.callTool({name: "save_research_evidence_note", arguments: researchNote});
  assert.equal(unavailable.isError, true);
  assert.equal(JSON.parse(unavailable.content[0].text).status, 409);
  const running = await library.jobs.claim();
  assert.equal(running.id, analysis.id);
  const quote = "Tidal flood measurements";
  await library.jobs.finish(running, {model: "mcp-fixture", findings: [{claim: "The station measured tidal flooding.",
    evidence: [{itemId: item.id, sha256, page: 1, method: "pdf-text", start: 0, end: quote.length, quote}]}]});
  const savedNote = await call(writer, "save_research_evidence_note", researchNote);
  assert.equal(savedNote.created, true);
  const {savedEvidence: [savedAnchor]} = await call(viewer, "get_research_job", {id: analysis.id});
  assert.deepEqual(savedAnchor, {findingIndex: 0, evidenceIndex: 0, id: savedNote.id, item: item.id,
    attachment: sha256, page: 1, revision: 1});
  assert.equal((await call(viewer, "resolve_reference_link", {id: savedAnchor.item, attachment: savedAnchor.attachment,
    annotation: savedAnchor.id})).annotation.id, savedNote.id);
  const {annotations: [researchPageNote]} = await call(viewer, "list_page_annotations", anchor);
  assert.equal(researchPageNote.id, savedNote.id);
  assert.equal(researchPageNote.researchEvidence.quote, quote);
  const parse = await call(writer, "start_research", {mode: "parse", sources: [{itemId: item.id, sha256}], idempotencyKey: randomUUID()});
  const parsing = await library.jobs.claim();
  assert.equal(parsing.id, parse.id);
  const curator = [{given: "Ana", family: "Perez"}];
  const start = extractedText.indexOf(curatorCredit);
  const citationEvidence = [{itemId: item.id, sha256, page: 1, method: "pdf-text", start,
    end: start + curatorCredit.length, quote: curatorCredit}];
  await library.jobs.finish(parsing, {model: "mcp-fixture", findings: [{field: "curator", claim: "Curator credit", value: curator,
    evidence: citationEvidence}]});
  const reviewed = await call(viewer, "get_research_job", {id: parse.id});
  assert.deepEqual(reviewed.result.metadataProposals, [{itemId: item.id, index: 0, field: "curator", value: curator}]);
  assert.deepEqual(reviewed.result.findings[0].evidence, citationEvidence);
  const reference = await call(viewer, "get_reference", {id: item.id});
  assert.equal(reference.data.curator, undefined);
  const approval = {id: item.id, jobId: parse.id, baseRevision: reference.revision, findings: [0], idempotencyKey: randomUUID()};
  await assert.rejects(viewer.callTool({name: "approve_metadata", arguments: approval}), /Tool approve_metadata not found/);
  const approvalReceipt = await call(writer, "approve_metadata", approval);
  assert.deepEqual(await call(writer, "approve_metadata", approval), approvalReceipt);
  assert.deepEqual((await call(viewer, "get_reference", {id: item.id})).data.curator, curator);
  await call(writer, "append_shared_note", {id: item.id, text: "A finding from the HTTP agent.", idempotencyKey: randomUUID()});
  assert.equal((await call(viewer, "read_shared_note", {id: item.id})).text, "A finding from the HTTP agent.");

  const kept = {id: randomUUID(), idempotencyKey: randomUUID(), data: {...item.data, title: "Retained catalogue record"}};
  await call(writer, "create_reference", kept);
  const {groups: [group], next: groupCursor} = await call(viewer, "list_duplicate_groups");
  assert.equal(groupCursor, null);
  assert.equal(group.identifier, item.data.DOI);
  assert.equal(group.count, 2);
  assert.deepEqual(await call(viewer, "list_duplicate_groups", {after: group.key}), {groups: [], next: null});
  assert.deepEqual(await call(isolated, "list_duplicate_groups"), {groups: [], next: null});
  const {items: copies} = await call(viewer, "list_duplicate_group_references", {key: group.key});
  assert.deepEqual(copies.map(copy => copy.id).sort(), [item.id, kept.id].sort());
  assert.deepEqual(await call(viewer, "list_duplicate_group_references", {key: group.key, after: copies[0].id}),
    {items: [copies[1]], next: null});
  const original = copies.find(copy => copy.id === item.id);
  const retained = copies.find(copy => copy.id === kept.id);
  const archive = {name: "archive_duplicate", arguments: {id: original.id, baseRevision: original.revision,
    target: retained.id, targetRevision: retained.revision, idempotencyKey: randomUUID()}};
  await assert.rejects(viewer.callTool(archive), /Tool archive_duplicate not found/);
  const foreignArchive = await isolated.callTool(archive);
  assert.equal(foreignArchive.isError, true);
  assert.equal(JSON.parse(foreignArchive.content[0].text).status, 404);
  const revised = await call(writer, "edit_reference", {id: kept.id, baseRevision: retained.revision,
    fields: {publisher: "Catalogue publisher"}, idempotencyKey: randomUUID()});
  const stale = await writer.callTool(archive);
  assert.equal(stale.isError, true);
  assert.equal(JSON.parse(stale.content[0].text).status, 409);
  const {marker} = await call(viewer, "render_citations", {clusters: [{id: "original", references: [{id: item.id, locator: "4"}]}]});
  const reviewedArchive = {...archive.arguments, targetRevision: revised.revision, idempotencyKey: randomUUID()};
  const archived = await call(writer, archive.name, reviewedArchive);
  assert.deepEqual({id: archived.id, duplicateOf: archived.duplicateOf, trashed: archived.trashed},
    {id: item.id, duplicateOf: kept.id, trashed: true});
  assert.deepEqual(await call(writer, archive.name, reviewedArchive), archived);
  assert.deepEqual((await call(viewer, "list_library_changes", {after: revised.cursor, through: archived.cursor})).changes, [archived]);
  assert.deepEqual(await call(viewer, "list_duplicate_groups"), {groups: [], next: null});
  assert.equal((await call(viewer, "search_references", {view: "trash"})).items[0].id, item.id);
  assert.deepEqual((await call(viewer, "relink_citations", {markers: [marker]})).sources,
    [{sourceId: item.id, status: "linked", itemId: kept.id, matchedBy: "duplicate"}]);
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: kept.id, attachment: sha256}),
    {id: item.id, matchedBy: "duplicate", attachmentAvailable: true});
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: item.id, attachment: sha256, annotation: savedNote.id}),
    {id: item.id, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: savedNote.id, page: 1}});
  const archivedPdf = await fetch(`http://127.0.0.1:${replicas[1].server.address().port}/v1/libraries/${main.id}/blobs/${sha256}`,
    {headers: {authorization: "Bearer " + reader.token}});
  assert.equal(archivedPdf.status, 200);
  assert.deepEqual(Buffer.from(await archivedPdf.arrayBuffer()), bytes);
  const restore = {id: item.id, baseRevision: archived.revision, trashed: false, idempotencyKey: randomUUID()};
  const restored = await call(writer, "set_reference_trash", restore);
  assert.equal(restored.duplicateOf, null);
  assert.deepEqual(await call(writer, "set_reference_trash", restore), restored);
  assert.deepEqual(await call(viewer, "resolve_reference_link", {id: item.id}), {id: item.id, matchedBy: "id"});
  const note = await call(viewer, "read_shared_note", {id: item.id});
  assert.equal(note.text, "A finding from the HTTP agent.");
  const follow = {name: "read_shared_note", arguments: {id: item.id, sinceRevision: note.revision, wait: 4}};
  nextReplica = 0;
  const watching = call(viewer, follow.name, follow.arguments);
  await noteWaitsOpen(0, 1);
  nextReplica = 0;
  const excess = await subscriber.callTool(follow);
  assert.equal(excess.isError, true);
  assert.equal(JSON.parse(excess.content[0].text).status, 429);
  const browserNote = new Y.Doc();
  t.after(() => browserNote.destroy());
  Y.applyUpdate(browserNote, Buffer.from((await library.note(item.id)).snapshot, "base64"));
  const vector = Y.encodeStateVector(browserNote);
  const body = browserNote.getText("body");
  body.insert(body.length, "\nAn edit from a collaborator.");
  const update = Buffer.from(Y.encodeStateAsUpdate(browserNote, vector)).toString("base64");
  const previousCursor = await library.changeCursor();
  const updated = await fetch(`http://127.0.0.1:${replicas[1].server.address().port}/v1/libraries/${main.id}/notes/${item.id}`, {
    method: "PUT", headers: {authorization: "Bearer " + editor.token, "content-type": "application/json"},
    body: JSON.stringify({update})
  });
  assert.equal(updated.status, 200);
  const {revision: currentNoteRevision} = await updated.json();
  assert.deepEqual(await watching, {id: item.id, revision: currentNoteRevision, text: body.toString(), next: null});
  assert.equal(await library.changeCursor(), previousCursor, "An editor update need only appear in the note feed");
  await noteWaitsOpen(0, 0);
  const unchanged = await call(viewer, follow.name, {...follow.arguments, sinceRevision: currentNoteRevision, wait: 1});
  assert.deepEqual(unchanged, {id: item.id, revision: currentNoteRevision, unchanged: true});
  const controller = new AbortController();
  nextReplica = 0;
  const cancelled = assert.rejects(subscriber.callTool({...follow, arguments: {...follow.arguments, sinceRevision: currentNoteRevision, wait: 20}},
    {signal: controller.signal}), /abort|cancel/i);
  await noteWaitsOpen(0, 1);
  controller.abort();
  await cancelled;
  await noteWaitsOpen(0, 0);
  assert.deepEqual((await call(isolated, "search_references")).items, []);
  assert.equal((await isolated.callTool({name: "get_reference", arguments: {id: item.id}})).isError, true);
  assert.deepEqual(new Set(receipts), new Set(["atlantic", "pacific"]));

  const url = endpoint(main.id);
  const auth = {authorization: "Bearer " + editor.token};
  const unauthenticated = await throughEdge(url);
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get("www-authenticate"), /^Bearer/);
  await unauthenticated.body.cancel();
  for (const [headers, status] of [
    [{...auth, origin: "https://foreign.example"}, 403],
    [{authorization: "Bearer " + other.token}, 401]
  ]) {
    const rejected = await throughEdge(url, {headers});
    assert.equal(rejected.status, status);
    await rejected.body.cancel();
  }
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(url, {headers: {...auth, host: "untrusted.example"}}, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  const backend = "http://127.0.0.1:" + replicas[0].server.address().port;
  const oversized = await new Promise((resolve, reject) => {
    const req = request(backend + url.pathname, {method: "POST", headers: {...auth, host: publicOrigin.host,
      origin: publicOrigin.origin, "content-type": "application/json", "content-length": 2_200_001}}, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    // The declared length alone should reject this request before any body is sent.
    req.flushHeaders();
  });
  assert.equal(oversized, 413);
  const beforeWait = await library.changeCursor();
  const legacyWait = call(viewer, "list_library_changes", {after: beforeWait, wait: 3});
  const deadline = performance.now() + 2000;
  while (!replicas.some(replica => replica.live.snapshot().changes.open === 1)) {
    assert.ok(performance.now() < deadline, "The legacy MCP reader opened an HTTP change wait");
    await delay(10);
  }
  const waited = await call(writer, "create_reference", {id: randomUUID(), idempotencyKey: randomUUID(),
    data: {type: "report", title: "Delivered to a waiting MCP reader"}});
  assert.deepEqual(await legacyWait, {changes: [waited]});
  const reconnected = await subscriber.listen({resourceSubscriptions: [uri]});
  const missed = await call(subscriber, "list_library_changes", {after: receipt.cursor});
  assert.ok(missed.changes.some(change => change.kind === "note-append" && change.id === item.id));
  const checkpoint = await call(subscriber, "list_library_changes", {after: head, through: receipt.cursor});
  assert.deepEqual(checkpoint, {through: receipt.cursor, next: null, changes: [receipt]});
  await library.members.revoke(reader.id);
  assert.equal(await Promise.race([reconnected.closed, delay(6000, "timeout", {ref: false})]), "graceful");
  await assert.rejects(viewer.listTools(), /401|Unauthorized|credential/);

  const beforeOutage = JSON.parse((await writer.readResource({uri})).contents[0].text).cursor;
  nextReplica = 0;
  const beforeDrain = await writer.listen({resourceSubscriptions: [uri]});
  await replicas[0].server.shutdown();
  assert.equal(await beforeDrain.closed, "graceful");
  const duringOutage = await call(writer, "create_reference", {id: randomUUID(), idempotencyKey: randomUUID(),
    data: {type: "report", title: "Saved on the surviving gateway"}});
  const afterDrain = await writer.listen({resourceSubscriptions: [uri]});
  assert.deepEqual(afterDrain.honoredFilter.resourceSubscriptions, [uri]);
  assert.deepEqual((await call(writer, "list_library_changes", {after: beforeOutage})).changes, [duringOutage]);
  const ahead = await writer.callTool({name: "list_library_changes", arguments: {after: String(BigInt(duringOutage.cursor) + 1n)}});
  assert.equal(ahead.isError, true);
  assert.equal(JSON.parse(ahead.content[0].text).status, 409);
  assert.deepEqual(JSON.parse(ahead.content[0].text).details, {cursor: duringOutage.cursor});
  await afterDrain.close();

  const importedId = randomUUID();
  const sample = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const input = {id: importedId, base64: sample.toString("base64"), filename: "Agent document.pdf", idempotencyKey: randomUUID()};
  const imported = await call(writer, "import_pdf", input);
  assert.equal(imported.id, importedId);
  assert.equal(imported.sha256, createHash("sha256").update(sample).digest("hex"));
  assert.deepEqual(await call(writer, "import_pdf", input), imported);
  const {data: importedReference} = await call(writer, "get_reference", {id: importedId});
  assert.equal(importedReference.title, "Agent document");
  assert.equal(importedReference.attachments[0].sha256, imported.sha256);
});
