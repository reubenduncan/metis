import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {buffer} from "node:stream/consumers";
import test from "node:test";
import {_electron, chromium} from "playwright";
import * as Y from "yjs";
import yazl from "yazl";
import {desktopReferenceLinkUrl} from "../client/reference-links.mjs";
import {openHosted} from "../service/hosted.mjs";
import {libraryContext} from "../service/context.mjs";
import {openLibrary} from "../service/library.mjs";
import {tokenDigest} from "../service/members.mjs";
import {oidcSettings} from "../service/oidc.mjs";
import {apiServer} from "../service/server.mjs";
import {testIssuer} from "../fixtures/oidc-provider.mjs";

test("packaged desktop signs in through an external browser and recovers offline drafts after institutional reauthorization", {
  timeout: 90000,
  skip: !(process.env.DATABASE_URL && process.env.METIS_PACKAGED_APP) && "Requires a test database and packaged Metis"
}, async t => {
  const issuer = await testIssuer(t);
  const root = await mkdtemp(join(tmpdir(), "metis-desktop-institution-"));
  const [scope, item, owner] = Array.from({length: 3}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const edge = createServer();
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  const origin = "http://127.0.0.1:" + edge.address().port;
  const settings = oidcSettings(issuer.settings(origin));
  let app, browser, gateway, holdLiveRecovery = false;
  async function startGateway() {
    gateway = apiServer(id => id === scope ? context : null,
      {ready: library.ready, provider: null, discover: null, identitySettings: settings});
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
  }
  await startGateway();
  edge.on("request", (req, res) => {
    const hold = holdLiveRecovery && /\/changes(?:\?|$)/.test(req.url);
    if (gateway.listening && !hold) gateway.emit("request", req, res);
    else res.writeHead(503, {"content-type": "application/json"}).end(JSON.stringify({error: "Gateway offline"}));
  });
  edge.on("upgrade", (req, socket, head) => {
    if (gateway.listening && !holdLiveRecovery) gateway.emit("upgrade", req, socket, head);
    else socket.destroy();
  });
  t.after(async () => {
    await Promise.all([app?.close(), browser?.close()]);
    if (gateway.listening) await gateway.shutdown();
    await new Promise(resolve => edge.close(resolve));
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  const enrollment = {name: "Institutional desktop editor", role: "editor", subject: issuer.state.subject};
  const member = await library.members.issue(enrollment, settings.issuer);
  await library.put(item, randomUUID(), 0, {type: "book", title: "Institutional library source"});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  await context.blobs.put(sha256, Readable.from([pdf]), (publish, size) =>
    library.attachPdf(item, randomUUID(), {sha256, size, name: "Institutional evidence.pdf"}, undefined, publish));
  const original = "Shared field notes";
  const initial = new Y.Doc();
  initial.getText("body").insert(0, original);
  await library.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(initial)));
  initial.destroy();
  const profile = join(root, "desktop");
  app = await _electron.launch({executablePath: process.env.METIS_PACKAGED_APP,
    args: process.env.METIS_TEST_NO_SANDBOX === "1" ? ["--no-sandbox"] : [], env: {...process.env, METIS_DESKTOP_PROFILE: profile}});
  browser = await chromium.launch();
  const outside = await browser.newPage();
  const page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  const dialog = page.getByRole("dialog", {name: "Connect to a shared library"});
  const reference = page.getByRole("button", {name: "Institutional library source", exact: true});
  const note = page.getByLabel("Shared note", {exact: true});
  const desktopSession = () => page.evaluate(() => window.metisDesktop.session());
  async function signIn() {
    await app.evaluate(({shell}) => {
      globalThis.metisDesktopAuthTest = new Promise(resolve => { shell.openExternal = async url => { resolve(url); }; });
    });
    await page.getByRole("button", {name: "Library connection"}).click();
    await dialog.getByLabel("Server address").fill(origin);
    await dialog.getByLabel("Shared library ID").fill(scope);
    await dialog.getByRole("button", {name: "Sign in with your institution"}).click();
    const launch = await app.evaluate(() => globalThis.metisDesktopAuthTest);
    assert.equal(new URL(launch).origin, origin);
    await outside.goto(launch);
    await outside.getByText("Signed in. You can close this tab and return to Metis.", {exact: true}).waitFor();
    await dialog.waitFor({state: "hidden"});
    await reference.click();
    await page.waitForFunction(() => !document.getElementById("note").disabled);
  }
  await page.getByRole("heading", {name: "Library", exact: true}).waitFor();
  const local = new URL(page.url()).origin;
  await signIn();
  const first = await desktopSession();
  assert.equal(new URL(page.url()).origin, local);
  assert.equal(first.institutional, true);
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(await readFile(join(profile, "shared-library.json"), "utf8"), /msd_|Institutional desktop editor/);
  await page.waitForFunction(text => document.getElementById("note").value === text, original);
  const openPdf = page.getByRole("button", {name: "Read Institutional evidence.pdf", exact: true});
  const reader = page.getByRole("dialog", {name: "Institutional evidence.pdf", exact: true});
  await openPdf.click();
  await reader.getByRole("button", {name: "Keep Institutional evidence.pdf offline", exact: true}).click();
  await reader.getByRole("button", {name: "Remove offline copy of Institutional evidence.pdf", exact: true}).waitFor();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();

  await gateway.shutdown();
  const draft = original + " with an offline edit";
  await note.fill(draft);
  await page.getByRole("heading", {name: "Pending shared notes"}).waitFor();
  await openPdf.click();
  await reader.getByRole("button", {name: "Add page note", exact: true}).click();
  const comment = "Annotation drafted before signing in again";
  await reader.getByLabel("Comment", {exact: true}).fill(comment);
  await reader.getByRole("button", {name: "Save annotation", exact: true}).click();
  await reader.getByText("Annotation pending sync.", {exact: true}).waitFor();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();
  const annotations = page.getByRole("region", {name: "Pending PDF annotations"});
  const newPdf = Buffer.concat([pdf, Buffer.from("\n% PDF queued during institutional outage\n")]);
  const newDigest = createHash("sha256").update(newPdf).digest("hex");
  await page.getByLabel("PDF file", {exact: true}).setInputFiles({name: "Offline institutional.pdf", mimeType: "application/pdf", buffer: newPdf});
  await page.getByRole("button", {name: "Attach PDF", exact: true}).click();
  const uploads = page.getByRole("region", {name: "Pending PDF uploads"});
  await uploads.getByText(/Waiting to upload/).waitFor();
  await page.getByRole("button", {name: "Manage collections", exact: true}).click();
  const collection = page.getByRole("dialog", {name: "Manage collections"});
  const collectionName = "Institutional fieldwork";
  await collection.getByLabel("Name", {exact: true}).fill(collectionName);
  await collection.getByRole("button", {name: "Save collection", exact: true}).click();
  await collection.getByText("Collection change saved on this device.", {exact: true}).waitFor();
  await collection.getByRole("button", {name: "Close", exact: true}).click();
  const collections = page.getByRole("region", {name: "Pending collection changes"});
  const publisher = "Institutional press";
  await page.getByText("Bibliographic details", {exact: true}).click();
  await page.getByLabel("Publisher", {exact: true}).fill(publisher);
  await page.getByRole("button", {name: "Save reference", exact: true}).click();
  const edits = page.getByRole("region", {name: "Pending reference edits"});
  await edits.getByText(/Waiting to sync/).waitFor();

  await library.members.revoke(member.id);
  assert.equal((await library.members.issue(enrollment, settings.issuer)).id, member.id);
  // Let queued writes see the expired credential before the live feed detects it.
  holdLiveRecovery = true;
  await startGateway();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const queues = [edits, annotations, uploads, collections];
  await Promise.all(queues.map(queue => queue.getByText(/Sign in again to resume/).first().waitFor()));
  assert.equal((await library.get(item)).revision, 2);

  holdLiveRecovery = false;
  await signIn();
  const renewed = await desktopSession();
  assert.equal(renewed.draftKey, first.draftKey);
  assert.notEqual(renewed.token, first.token);
  await page.waitForFunction(text => document.getElementById("note").value === text, draft);
  await page.getByRole("heading", {name: "Pending shared notes"}).waitFor({state: "hidden"});
  await Promise.all(queues.map(queue => queue.waitFor({state: "hidden"})));
  const saved = await library.get(item);
  assert.equal(saved.data.publisher, publisher);
  assert.ok(saved.data.attachments.some(file => file.sha256 === newDigest));
  assert.ok((await library.collections.list()).collections.some(entry => entry.name === collectionName));
  const {annotations: [savedAnnotation]} = await library.annotations.list(item, {attachment: sha256, page: 1});
  assert.equal(savedAnnotation.comment, comment);
  const state = new Y.Doc();
  Y.applyUpdate(state, Buffer.from((await library.note(item)).snapshot, "base64"));
  assert.equal(state.getText("body").toString(), draft);
  state.destroy();
});

test("packaged desktop reopens a shared library offline and syncs drafts after reconnecting", {
  timeout: 150000,
  skip: !(process.env.DATABASE_URL && process.env.METIS_PACKAGED_APP) && "Requires a test database and packaged Metis"
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-shared-window-"));
  const profile = join(root, "desktop"), topology = join(root, "topology.json");
  const scope = randomUUID(), item = randomUUID(), owner = randomBytes(32).toString("hex");
  const shard = "desktop-" + randomUUID().slice(0, 8);
  await writeFile(topology, JSON.stringify({directoryEnv: "DATABASE_URL", shards: [
    {id: shard, region: "test", databaseEnv: "DATABASE_URL", blobRoot: join(root, "server-files")}
  ]}));
  const hosted = await openHosted(topology);
  let gateway, app, port;
  t.after(async () => {
    await app?.close();
    if (gateway?.listening) await gateway.shutdown();
    await hosted.close();
    await rm(root, {recursive: true, force: true});
  });
  await hosted.migrate();
  await hosted.provision(scope, shard, owner);
  const {library, blobs} = await hosted.resolveLibrary(scope);
  const {token} = await library.members.issue({name: "Desktop editor", role: "editor"});
  async function startGateway() {
    gateway = apiServer(hosted.resolveLibrary, {ready: hosted.ready, provider: null, discover: null});
    gateway.listen(port ?? 0, "127.0.0.1");
    await once(gateway, "listening");
    port = gateway.address().port;
    return "http://127.0.0.1:" + port;
  }
  const origin = await startGateway();
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const offlinePdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const offlineDigest = createHash("sha256").update(offlinePdf).digest("hex");
  const remotePdf = Buffer.concat([pdf, Buffer.from("\n% independently attached version\n")]);
  const remoteDigest = createHash("sha256").update(remotePdf).digest("hex");
  const upload = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha256, {method: "PUT", body: pdf,
    headers: {authorization: "Bearer " + token, "content-type": "application/octet-stream"}});
  assert.equal(upload.status, 200);
  await library.put(item, randomUUID(), 0, {type: "book", title: "Hosted notes", attachments: [{sha256, name: "Wonderland.pdf"}]});
  const shelf = randomUUID(), movable = randomUUID(), review = randomUUID(), remoteParent = randomUUID(), keepCollection = randomUUID();
  const saveCollection = (id, name, parent = null, baseRevision = 0) => library.collections.put(id, randomUUID(), {baseRevision, name, parent});
  await saveCollection(shelf, "Old shelf");
  await saveCollection(movable, "Movable shelf", shelf);
  await saveCollection(review, "Review shelf");
  await saveCollection(remoteParent, "Remote parent");
  await saveCollection(keepCollection, "Keep shelf");
  await library.collections.membership(shelf, item, randomUUID(), true);
  const edited = randomUUID(), removed = randomUUID(), kept = randomUUID(), recovered = randomUUID();
  const pageNote = (comment, baseRevision = 0) => ({attachment: sha256, page: 1, baseRevision, kind: "page-note", comment});
  const serverRects = [[55, 61, 110, 73]];
  const sharedHighlight = {...pageNote("Shared comment"), kind: "highlight", quote: "Original quotation", rects: [[50, 60, 100, 70]]};
  await library.annotations.write(item, edited, randomUUID(), sharedHighlight);
  await library.annotations.write(item, removed, randomUUID(), pageNote("Note to remove"));
  await library.annotations.write(item, kept, randomUUID(), pageNote("Note under review"));
  await library.annotations.write(item, recovered, randomUUID(), pageNote("Note removed during the outage"));
  const document = new Y.Doc();
  document.getText("body").insert(0, "Shared library note");
  await library.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(document)));

  const launch = async link => {
    const args = process.env.METIS_TEST_NO_SANDBOX === "1" ? ["--no-sandbox"] : [];
    if (link) args.push("--", link);
    app = await _electron.launch({executablePath: process.env.METIS_PACKAGED_APP,
      args, env: {...process.env, METIS_DESKTOP_PROFILE: profile}});
    return app.firstWindow();
  };
  let window = await launch();
  await window.getByRole("heading", {name: "Library", exact: true}).waitFor();
  const localOrigin = new URL(window.url()).origin;
  await window.getByRole("button", {name: "Library connection"}).click();
  await window.getByLabel("Server address").fill(origin);
  await window.getByLabel("Shared library ID").fill(scope);
  await window.getByLabel("Shared library access token").fill(token);
  await window.getByRole("button", {name: "Open shared library"}).click();
  await window.getByRole("button", {name: "Hosted notes", exact: true}).click();
  assert.equal(new URL(window.url()).origin, localOrigin);
  await window.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
    value: {writeText: async value => { globalThis.metisCopiedLink = value; }}}));
  await window.getByRole("button", {name: "Copy reference link", exact: true}).click();
  const referenceLink = origin + "/#library=" + scope + "&reference=" + item;
  assert.equal(await window.evaluate(() => globalThis.metisCopiedLink), referenceLink);
  assert.equal(await window.locator("#openDesktopResearch").isVisible(), false);
  await assert.rejects(window.evaluate(() => window.metisDesktop.saveResearchSettings(null)), /Open the local library/);
  const savedConnection = await readFile(join(profile, "shared-library.json"), "utf8");
  assert.doesNotMatch(savedConnection, new RegExp(token));
  assert.ok(JSON.parse(savedConnection).ciphertext, "The system credential store must remember the shared workspace");
  await window.waitForFunction(() => document.getElementById("note").value === "Shared library note");
  const ranged = await window.evaluate(async digest => {
    const session = await window.metisDesktop.session();
    const response = await fetch(session.base + "/blobs/" + digest, {headers: {
      authorization: "Bearer " + session.token, range: "bytes=0-4", "if-range": '"' + digest + '"'
    }});
    const stale = await fetch(session.base + "/blobs/" + digest, {headers: {
      authorization: "Bearer " + session.token, range: "bytes=0-4", "if-range": '"stale"'
    }});
    await stale.body.cancel();
    return {status: response.status, etag: response.headers.get("etag"), text: await response.text(), stale: stale.status};
  }, sha256);
  assert.deepEqual(ranged, {status: 206, etag: '"' + sha256 + '"', text: "%PDF-", stale: 200});
  const readPdf = async () => {
    await window.getByRole("button", {name: "Read Wonderland.pdf"}).click();
    await window.locator("#readerSheet").waitFor({state: "visible"});
  };
  const annotation = comment => window.locator("#annotationList li").filter({has: window.getByText(comment, {exact: true})});
  await readPdf();
  const reader = window.getByRole("dialog", {name: "Wonderland.pdf", exact: true});
  await reader.getByRole("button", {name: "Keep Wonderland.pdf offline", exact: true}).click();
  await reader.getByRole("button", {name: "Remove offline copy of Wonderland.pdf", exact: true}).waitFor();
  await window.getByRole("button", {name: "Copy PDF page link", exact: true}).click();
  assert.equal(await window.evaluate(() => globalThis.metisCopiedLink), referenceLink + "&attachment=" + sha256 + "&page=1");
  await annotation("Shared comment").waitFor();
  await window.getByRole("button", {name: "Close reader"}).click();
  await window.getByRole("button", {name: "Remove offline copy of Wonderland.pdf", exact: true}).waitFor();
  await window.getByRole("button", {name: "Remove from Old shelf"}).waitFor();
  const publisher = "Updated before disconnecting";
  const revisedReference = await library.patch(item, randomUUID(), 1, {publisher});
  await window.waitForFunction(expected => document.querySelector('[data-field="publisher"]').value === expected, publisher);

  const researchJob = randomUUID(), question = "Who is introduced?", claim = "The text introduces Alice.";
  const researchSource = {itemId: item, sha256};
  await library.jobs.submit(researchJob, {mode: "analyse", question, sources: [researchSource]}, undefined,
    {provider: {url: new URL("http://127.0.0.1:1/chat"), model: "offline-desktop-fixture"}});
  const running = await library.jobs.claim();
  assert.equal(running.id, researchJob);
  const quote = "Alice";
  await library.jobs.finish(running, {model: "offline-desktop-fixture", findings: [{claim, evidence: [
    {...researchSource, page: 1, method: "pdf-text", start: 0, end: quote.length, quote}
  ]}]});
  await library.annotations.saveResearchEvidence(await library.jobs.job(researchJob), randomUUID(), {findingIndex: 0, evidenceIndex: 0},
    undefined, async () => {});
  async function openResearchEvidence({offline = false} = {}) {
    await window.getByRole("button", {name: "Research workspace", exact: true}).click();
    const workspace = window.getByRole("dialog", {name: "Research workspace", exact: true});
    await workspace.getByRole("button", {name: question, exact: true}).click();
    if (offline) await workspace.getByText("Showing research saved on this device.", {exact: true}).waitFor();
    await workspace.getByRole("button", {name: "Open saved page note", exact: true}).click();
    await window.locator('#annotationList li[aria-current="true"]').getByText(claim, {exact: true}).waitFor();
    assert.equal(await window.getByLabel("Page", {exact: true}).inputValue(), "1");
    assert.equal(await window.locator("#readerEvidenceQuote").textContent(), quote);
    await window.getByRole("button", {name: "Close reader", exact: true}).click();
    await workspace.getByRole("button", {name: "Close", exact: true}).click();
  }
  await openResearchEvidence();

  await gateway.shutdown();
  const collections = () => window.getByRole("dialog", {name: "Manage collections"});
  const collectionRecord = () => collections().getByLabel("Collection to edit");
  const collectionParent = () => collections().getByLabel("Parent collection");
  const collectionStatus = () => collections().getByRole("status");
  const collectionDraft = label => window.locator("#collectionQueue li").filter({has: window.getByText(label, {exact: true})});
  async function editCollection({collection = "New collection", name, parent}) {
    await collectionRecord().selectOption({label: collection});
    if (name) await collections().getByLabel("Name", {exact: true}).fill(name);
    if (parent) await collectionParent().selectOption({label: parent});
    await collections().getByRole("button", {name: "Save collection"}).click();
    await collectionStatus().getByText("Collection change saved on this device.", {exact: true}).waitFor();
  }
  async function deleteCollection(collection) {
    await collectionRecord().selectOption({label: collection});
    window.once("dialog", dialog => dialog.accept());
    await collections().getByRole("button", {name: "Delete collection"}).click();
    await collectionStatus().getByText("Collection deletion saved on this device.", {exact: true}).waitFor();
  }
  const offlineChild = "Offline project › Sources";
  async function addToOfflineChild() {
    await window.getByLabel("Add to collection", {exact: true}).selectOption({label: offlineChild});
    await window.getByRole("button", {name: "Add reference to collection"}).click();
    await window.getByRole("button", {name: "Remove from " + offlineChild}).waitFor();
  }
  await window.getByRole("button", {name: "Remove from Old shelf"}).click();
  await collectionDraft("Remove Hosted notes from Old shelf · Waiting to sync").waitFor();
  await window.getByRole("button", {name: "Manage collections"}).click();
  await editCollection({name: "Offline project"});
  await editCollection({name: "Sources", parent: "Offline project"});
  await editCollection({collection: "Old shelf › Movable shelf", parent: "Offline project"});
  await editCollection({collection: "Review shelf", name: "Desktop shelf"});
  await deleteCollection("Old shelf");
  await deleteCollection("Keep shelf");
  await collections().getByRole("button", {name: "Close", exact: true}).click();
  await addToOfflineChild();
  await window.getByLabel("Title", {exact: true}).fill("Desktop title draft");
  await window.getByRole("button", {name: "Save reference"}).click();
  await window.getByText("Desktop title draft · Waiting to sync", {exact: true}).waitFor();
  await window.getByLabel("Shared note", {exact: true}).fill("Shared library note with an offline edit");
  await window.getByRole("heading", {name: "Pending shared notes"}).waitFor();
  await readPdf();
  await annotation("Shared comment").getByRole("button", {name: "Edit comment"}).click();
  await window.getByLabel("Comment", {exact: true}).fill("Desktop comment");
  await window.getByRole("button", {name: "Save annotation"}).click();
  await annotation("Desktop comment").getByText("Annotation pending sync.", {exact: true}).waitFor();
  window.once("dialog", dialog => dialog.accept());
  await annotation("Note to remove").getByRole("button", {name: "Delete annotation"}).click();
  await annotation("Note to remove").getByText("Deletion pending.", {exact: true}).waitFor();
  window.once("dialog", dialog => dialog.accept());
  await annotation("Note under review").getByRole("button", {name: "Delete annotation"}).click();
  await annotation("Note under review").getByText("Deletion pending.", {exact: true}).waitFor();
  const recoveryComment = "Draft from before the remote deletion";
  await annotation("Note removed during the outage").getByRole("button", {name: "Edit comment"}).click();
  await window.getByLabel("Comment", {exact: true}).fill(recoveryComment);
  await window.getByRole("button", {name: "Save annotation"}).click();
  await annotation(recoveryComment).getByText("Annotation pending sync.", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Add page note"}).click();
  await window.getByLabel("Comment", {exact: true}).fill("Offline page note");
  await window.getByRole("button", {name: "Save annotation"}).click();
  await annotation("Offline page note").getByText("Annotation pending sync.", {exact: true}).waitFor();
  await window.locator("#readerText span").first().evaluate(span => {
    const selection = getSelection();
    const range = document.createRange();
    range.selectNodeContents(span);
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await window.getByRole("button", {name: "Highlight selection"}).click();
  await window.getByLabel("Comment", {exact: true}).fill("Offline highlight");
  await window.getByRole("button", {name: "Save annotation"}).click();
  await annotation("Offline highlight").getByText("Annotation pending sync.", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Close reader"}).click();
  async function queuePdf(name, title) {
    await window.getByLabel("PDF file").setInputFiles({name, mimeType: "application/pdf", buffer: offlinePdf});
    await window.getByRole("button", {name: "Attach PDF", exact: true}).click();
    await window.getByText(`${name} · ${title} · Waiting to upload`, {exact: true}).waitFor();
  }
  await queuePdf("Offline source.pdf", "Desktop title draft");
  await window.getByRole("button", {name: "Add reference", exact: true}).click();
  await window.getByLabel("Title", {exact: true}).fill("Created while offline");
  await window.getByRole("button", {name: "Save reference"}).click();
  await window.getByText("Created while offline · Waiting to sync", {exact: true}).waitFor();
  await queuePdf("Offline creation.pdf", "Created while offline");
  await addToOfflineChild();
  await window.getByLabel("Collection", {exact: true}).selectOption({label: offlineChild});
  await window.getByRole("button", {name: "Created while offline", exact: true}).waitFor();
  await window.getByRole("button", {name: "Hosted notes", exact: true}).waitFor();
  assert.ok(await window.evaluate(async item => {
    const {draftKey} = await window.metisDesktop.session();
    const cache = await caches.open("metis-shared-metadata-" + draftKey);
    const path = "/_offline/items/" + item;
    const requests = (await cache.keys()).filter(entry => [path, path + "/annotations"].includes(new URL(entry.url).pathname));
    for (const request of requests) await cache.delete(request);
    return requests.length;
  }, item) >= 2);
  const gracefulQuit = join(root, "will-quit");
  await app.evaluate(({app}, marker) => {
    app.once("will-quit", () => process.getBuiltinModule("fs").writeFileSync(marker, "complete"));
  }, gracefulQuit);
  await app.close();
  app = null;
  assert.equal(await readFile(gracefulQuit, "utf8"), "complete");

  window = await launch(desktopReferenceLinkUrl({origin, library: scope, reference: item, attachment: sha256, annotation: edited, page: 1}));
  await window.waitForURL(localOrigin + "/", {waitUntil: "domcontentloaded"});
  assert.equal((await window.evaluate(() => window.metisDesktop.session())).origin, origin);
  await window.getByText("Showing saved library data.", {exact: false}).waitFor();
  await window.locator("#annotationList [aria-current='true']").getByText("Desktop comment", {exact: true}).waitFor();
  assert.equal(await window.getByLabel("Page", {exact: true}).inputValue(), "1");
  await window.getByRole("button", {name: "Close reader"}).click();
  await openResearchEvidence({offline: true});
  await window.getByText("Offline source.pdf · Desktop title draft · Waiting to upload", {exact: true}).waitFor();
  await window.getByText("Offline creation.pdf · Created while offline · Waiting to upload", {exact: true}).waitFor();
  await collectionDraft("Create Offline project · Waiting to sync").waitFor();
  await collectionDraft("Add Created while offline to " + offlineChild + " · Waiting to sync").waitFor();
  await window.getByRole("button", {name: "Hosted notes", exact: true}).click();
  await window.getByRole("button", {name: "Remove from " + offlineChild}).waitFor();
  assert.equal(await window.getByRole("button", {name: "Remove from Old shelf"}).count(), 0);
  await window.waitForFunction(() => document.getElementById("title").value === "Desktop title draft");
  assert.equal(await window.locator('[data-field="publisher"]').inputValue(), publisher);
  await window.waitForFunction(() => document.getElementById("note").value === "Shared library note with an offline edit");
  await readPdf();
  await annotation("Desktop comment").getByText("Annotation pending sync.", {exact: true}).waitFor();
  await annotation("Offline page note").getByText("Annotation pending sync.", {exact: true}).waitFor();
  await annotation("Offline highlight").getByText("Annotation pending sync.", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Close reader"}).click();

  await library.patch(item, randomUUID(), revisedReference.revision, {publisher: "Remote editor"});
  await saveCollection(review, "Review shelf", remoteParent, 1);
  await saveCollection(keepCollection, "Renamed remotely", null, 1);
  const remoteUpdate = Y.encodeStateVector(document);
  document.getText("body").insert(0, "Remote prefix. ");
  await library.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(document, remoteUpdate)));
  await library.annotations.write(item, edited, randomUUID(), {...sharedHighlight, comment: "Remote comment",
    quote: "Updated quotation", rects: serverRects, baseRevision: 1});
  await library.annotations.write(item, kept, randomUUID(), pageNote("Keep server note", 1));
  for (const note of [removed, recovered]) {
    await library.annotations.write(item, note, randomUUID(), {baseRevision: 1}, undefined, {remove: true});
  }
  await blobs.put(remoteDigest, Readable.from([remotePdf]), (publish, size) =>
    library.attachPdf(item, randomUUID(), {sha256: remoteDigest, size, name: "Another editor.pdf"}, undefined, publish));
  const lostReply = Promise.withResolvers();
  let drop = true;
  await window.route("**/annotations/*", async route => {
    if (drop && route.request().method() === "PUT" && route.request().postDataJSON().comment === "Offline page note") {
      drop = false;
      const response = await route.fetch();
      lostReply.resolve(response.status());
      return route.abort("failed");
    }
    return route.continue();
  });
  const lostUpload = Promise.withResolvers();
  let uploadKey;
  await window.route(`**/items/${item}/pdf/${offlineDigest}`, async route => {
    const key = route.request().headers()["idempotency-key"];
    if (uploadKey) {
      assert.equal(key, uploadKey);
      return route.continue();
    }
    uploadKey = key;
    const response = await route.fetch();
    lostUpload.resolve(response.status());
    await route.abort("failed");
  });
  const lostCollection = Promise.withResolvers();
  let collectionKey;
  await window.route("**/collections/*", async route => {
    if (route.request().method() !== "PUT" || route.request().postDataJSON()?.name !== "Offline project") return route.continue();
    const key = route.request().headers()["idempotency-key"];
    if (collectionKey) {
      assert.equal(key, collectionKey);
      return route.continue();
    }
    collectionKey = key;
    const response = await route.fetch();
    lostCollection.resolve(response.status());
    await route.abort("failed");
  });
  await startGateway();
  await window.getByRole("button", {name: "Desktop title draft", exact: true}).waitFor();
  await window.getByRole("button", {name: "Created while offline", exact: true}).waitFor();
  await window.getByRole("heading", {name: "Pending shared notes"}).waitFor({state: "hidden"});
  assert.equal(await lostReply.promise, 200);
  assert.equal(await lostUpload.promise, 201);
  assert.equal(await lostCollection.promise, 200);
  await window.getByRole("heading", {name: "Pending PDF uploads"}).waitFor({state: "hidden"});
  const {data: linked} = await library.get(item);
  assert.deepEqual(linked.attachments.map(file => file.sha256).sort(), [sha256, remoteDigest, offlineDigest].sort());
  assert.equal(linked.attachments.find(file => file.sha256 === offlineDigest).name, "Offline source.pdf");
  const {items: [created]} = await library.list(null, "Created while offline");
  assert.deepEqual((await library.get(created.id)).data.attachments.map(file => [file.sha256, file.name]), [[offlineDigest, "Offline creation.pdf"]]);
  const collectionSnapshot = () => library.collections.list().then(page => page.collections);
  const editShelf = collectionDraft("Edit Review shelf · Needs review");
  await editShelf.getByText("Server collection: Review shelf · Remote parent", {exact: true}).waitFor();
  assert.equal((await collectionSnapshot()).find(entry => entry.id === review).name, "Review shelf");
  await editShelf.getByRole("button", {name: "Apply my changes"}).click();
  const deleteShelf = collectionDraft("Delete Keep shelf · Needs review");
  await deleteShelf.getByText("Server collection: Renamed remotely · No parent", {exact: true}).waitFor();
  await deleteShelf.getByRole("button", {name: "Keep server version"}).click();
  await window.getByRole("heading", {name: "Pending collection changes"}).waitFor({state: "hidden"});
  const savedCollections = await collectionSnapshot();
  const parent = savedCollections.find(entry => entry.name === "Offline project");
  const child = savedCollections.find(entry => entry.name === "Sources");
  assert.deepEqual(savedCollections.filter(entry => entry.name === "Offline project").map(entry => entry.revision), [1]);
  assert.equal(child.parent, parent.id);
  assert.deepEqual(savedCollections.find(entry => entry.id === review), {id: review, parent: remoteParent, name: "Desktop shelf", revision: 3});
  assert.equal(savedCollections.find(entry => entry.id === movable).parent, parent.id);
  assert.equal(savedCollections.find(entry => entry.id === keepCollection).name, "Renamed remotely");
  assert.ok(!savedCollections.some(entry => entry.id === shelf));
  assert.deepEqual(await library.collections.forItem(item), [child.id]);
  assert.deepEqual(await library.collections.forItem(created.id), [child.id]);
  await window.getByText(/ · page 1 · Needs review$/).first().waitFor();
  await window.getByRole("button", {name: "Retry annotation sync"}).click();
  const serverAnnotations = () => library.annotations.list(item, {attachment: sha256, page: 1}).then(result => result.annotations);
  assert.equal((await serverAnnotations()).find(note => note.id === edited).comment, "Remote comment");
  await readPdf();
  await annotation("Desktop comment").getByText("Server comment: Remote comment", {exact: true}).waitFor();
  await annotation("Desktop comment").getByRole("button", {name: "Apply my comment"}).click();
  await annotation("Desktop comment").getByText("Annotation needs review.", {exact: true}).waitFor({state: "hidden"});
  await annotation("Keep server note").getByRole("button", {name: "Keep server version"}).click();
  await annotation("Keep server note").getByText("Annotation needs review.", {exact: true}).waitFor({state: "hidden"});
  await annotation(recoveryComment).getByText("Another editor deleted this annotation.", {exact: true}).waitFor();
  await annotation(recoveryComment).getByRole("button", {name: "Save as new annotation"}).click();
  await window.getByRole("button", {name: "Close reader"}).click();
  await window.getByRole("heading", {name: "Pending PDF annotations"}).waitFor({state: "hidden"});
  const annotations = await serverAnnotations();
  const updated = annotations.find(note => note.id === edited);
  assert.equal(updated.comment, "Desktop comment");
  assert.equal(updated.revision, 3);
  assert.equal(updated.quote, "Updated quotation");
  assert.deepEqual(updated.rects, serverRects);
  assert.ok(!annotations.some(note => note.id === removed));
  assert.ok(!annotations.some(note => note.id === recovered));
  assert.deepEqual(annotations.filter(note => note.comment === recoveryComment).map(note => note.revision), [1]);
  assert.equal(annotations.find(note => note.id === kept).comment, "Keep server note");
  assert.deepEqual(annotations.filter(note => note.comment === "Offline page note").map(note => note.revision), [1]);
  assert.ok(annotations.some(note => note.kind === "highlight" && note.comment === "Offline highlight" && note.rects.length));
  assert.equal((await library.get(item)).data.publisher, "Remote editor");
  const result = new Y.Doc();
  Y.applyUpdate(result, Buffer.from((await library.note(item)).snapshot, "base64"));
  assert.equal(result.getText("body").toString(), "Remote prefix. Shared library note with an offline edit");

  await window.getByRole("button", {name: "Desktop title draft", exact: true}).click();
  const beforeColdStart = (await library.get(item)).revision;
  const transferred = randomUUID();
  const transferTitle = "Reference transferred while offline";
  const transferFile = "Transfer from another library.zip";
  const transferPath = join(root, transferFile);
  const archive = new yazl.ZipFile();
  archive.addBuffer(Buffer.from(JSON.stringify({version: 2, reference: {id: transferred, type: "book", title: transferTitle},
    files: [{sha256: offlineDigest, size: offlinePdf.length, name: "Transferred.pdf", contentType: "application/pdf"}],
    annotations: [{id: randomUUID(), attachment: offlineDigest, page: 1, kind: "page-note", comment: "Transferred observation"}]
  })), "reference.json");
  archive.addBuffer(offlinePdf, "files/" + offlineDigest);
  archive.end();
  await writeFile(transferPath, await buffer(archive.outputStream));

  await gateway.shutdown();
  const coldStartTitle = "Saved before reopening offline";
  await window.getByLabel("Title", {exact: true}).fill(coldStartTitle);
  await window.getByRole("button", {name: "Save reference"}).click();
  await window.getByText(coldStartTitle + " · Waiting to sync", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Bibliography", exact: true}).click();
  const bibliography = window.getByRole("dialog", {name: "Bibliography", exact: true});
  await bibliography.getByLabel("Reference package ZIP").setInputFiles(transferPath);
  await bibliography.getByRole("button", {name: "Import reference package"}).click();
  await bibliography.getByText("Reference package saved on this device. Metis will retry automatically.").waitFor();
  await bibliography.getByRole("button", {name: "Close", exact: true}).click();
  await rm(transferPath);
  assert.equal(await window.evaluate(async () => {
    const {draftKey} = await window.metisDesktop.session();
    return caches.delete("metis-shared-metadata-" + draftKey);
  }), true);
  await app.close();
  app = null;
  window = await launch();
  await window.getByText("The shared library is unavailable. Reconnecting automatically.", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Download draft", exact: true}).waitFor();
  const pendingTransfer = window.getByRole("region", {name: "Pending reference packages"});
  await pendingTransfer.getByText(transferFile + " · Waiting to import", {exact: true}).waitFor();
  const libraryHeading = window.getByRole("heading", {name: "Library", exact: true});
  assert.equal(await libraryHeading.isVisible(), false);
  let transferAttempts = 0, transferKey;
  await window.route("**/reference-packages", async route => {
    transferAttempts++;
    transferKey = route.request().headers()["idempotency-key"];
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.abort("connectionreset");
  });
  const receiptResponse = window.waitForResponse(response => response.status() === 200 &&
    new URL(response.url()).pathname.endsWith("/receipts/" + transferKey));
  await startGateway();
  await libraryHeading.waitFor();
  await window.getByRole("heading", {name: "Pending reference edits"}).waitFor({state: "hidden"});
  const reopened = await library.get(item);
  assert.equal(reopened.data.title, coldStartTitle);
  assert.equal(reopened.revision, beforeColdStart + 1);
  const transferReceipt = await (await receiptResponse).json();
  assert.equal(transferReceipt.id, transferred);
  assert.equal(transferAttempts, 1);
  await pendingTransfer.waitFor({state: "hidden"});
  await window.getByRole("button", {name: transferTitle, exact: true}).click();
  await window.getByRole("button", {name: "Read Transferred.pdf", exact: true}).click();
  await window.locator("#annotationList").getByText("Transferred observation", {exact: true}).waitFor();
  await window.getByRole("button", {name: "Close reader", exact: true}).click();

  await window.getByRole("button", {name: coldStartTitle, exact: true}).click();
  await window.getByRole("button", {name: "Read Another editor.pdf", exact: true}).waitFor();
  await gateway.shutdown();
  await app.close();
  app = null;
  window = await launch(desktopReferenceLinkUrl({origin, library: scope, reference: item, attachment: remoteDigest, page: 2}));
  await window.getByText("The link will open when the shared library is reachable.", {exact: true}).waitFor();
  const deferredPdf = window.getByRole("dialog", {name: "Another editor.pdf", exact: true});
  assert.equal(await deferredPdf.isVisible(), false);
  await startGateway();
  await deferredPdf.locator("#readerSheet").waitFor({state: "visible"});
  assert.equal(await window.getByLabel("Page", {exact: true}).inputValue(), "2");
  await window.getByRole("button", {name: "Close reader", exact: true}).click();

  await window.getByRole("button", {name: "Library connection"}).click();
  await window.getByRole("button", {name: "Use local library"}).click();
  await window.getByText("Research library", {exact: true}).waitFor();
  assert.equal(await window.getByRole("button", {name: coldStartTitle, exact: true}).count(), 0);
});
