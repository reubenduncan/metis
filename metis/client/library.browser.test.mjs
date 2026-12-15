import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {fileURLToPath} from "node:url";
import {Readable} from "node:stream";
import {buffer} from "node:stream/consumers";
import {mkdtemp, readFile, rm, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {chromium} from "playwright";
import * as Y from "yjs";
import yazl from "yazl";
import {decodeTransfer} from "../citations/manifest.mjs";
import {hostedWorkspace} from "../desktop/hosted-workspace.mjs";
import {libraryContext} from "../service/context.mjs";
import {extractPdf, ocrSettings} from "../service/extract.mjs";
import {openLibrary} from "../service/library.mjs";
import {tokenDigest} from "../service/members.mjs";
import {api, apiServer} from "../service/server.mjs";
import {ApiError} from "../service/errors.mjs";
import {oidcSettings} from "../service/oidc.mjs";
import {testIssuer} from "../fixtures/oidc-provider.mjs";
import {rangedPdf, secondPageRange} from "../fixtures/ranged-pdf.mjs";
import {textPdf} from "../fixtures/text-pdf.mjs";

test("the browser transfers a reference with its PDFs and updates annotations in an open reader", {timeout: 30000}, async t => {
  const [sourceId, targetId, id, owner] = Array.from({length: 4}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-package-browser-"));
  const source = await openLibrary(process.env.DATABASE_URL, sourceId);
  const target = await openLibrary(process.env.DATABASE_URL, targetId);
  const contexts = new Map([[sourceId, source], [targetId, target]].map(([scope, library]) =>
    [scope, libraryContext(library, scope, tokenDigest(owner), root)]));
  const server = apiServer(scope => contexts.get(scope), {ready: async () => true, provider: null, discover: null});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.shutdown();
    await Promise.all([source.close(), target.close()]);
    await rm(root, {recursive: true, force: true});
  });
  await source.put(id, randomUUID(), 0, {type: "book", title: "Source to share"});
  await target.put(id, randomUUID(), 0, {type: "book", title: "Team's saved source"});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  async function attach(scope, bytes, name, item = id) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const {library, blobs} = contexts.get(scope);
    await blobs.put(sha256, Readable.from([bytes]), (publish, size) =>
      library.attachPdf(item, randomUUID(), {sha256, size, name}, undefined, publish));
    return sha256;
  }
  const sha256 = await attach(sourceId, pdf, "Shared.pdf");
  await attach(targetId, pdf, "Shared.pdf");
  await attach(sourceId, Buffer.concat([pdf, Buffer.from("\n% Supplement\n")]), "Supplement.pdf");
  const annotationId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const original = await source.get(id);
  await source.patch(id, randomUUID(), original.revision, {zotero: {origin: randomUUID()},
    attachments: original.data.attachments.map(file => file.sha256 === sha256 ? {...file, annotations: [{id: annotationId,
      type: 2, comment: "Verify the page evidence", position: '{"pageIndex":1}'}]} : file)});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const shared = await fetch(origin + "/v1/libraries/" + sourceId + "/items/" + id + "/annotations/zotero", {
    method: "POST", headers: {authorization: "Bearer " + owner, "idempotency-key": randomUUID()}
  });
  assert.equal(shared.status, 200);
  assert.equal((await shared.json()).addedAnnotations, 1);
  async function open(scope, controlClock = false) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    if (controlClock) await page.clock.install();
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(owner);
    await page.getByRole("button", {name: "Open library"}).click();
    return page;
  }
  const [from, to, viewer] = await Promise.all([open(sourceId), open(targetId), open(targetId, true)]);
  await viewer.getByRole("button", {name: "Team's saved source", exact: true}).click();
  await viewer.getByRole("button", {name: "Read Shared.pdf", exact: true}).click();
  const pageAnnotations = response => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/items/" + id + "/annotations") && url.searchParams.get("page") === "2";
  };
  const [emptyPage] = await Promise.all([viewer.waitForResponse(pageAnnotations),
    viewer.getByRole("button", {name: "Next page", exact: true}).click()]);
  assert.deepEqual((await emptyPage.json()).annotations, []);
  // Freeze polling so the next request can only come from the live change feed.
  await viewer.clock.pauseAt(await viewer.evaluate(() => Date.now() + 300));
  await from.getByRole("button", {name: "Source to share", exact: true}).click();
  await from.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
    value: {writeText: async value => { window.metisCopiedLink = value; }}}));
  await from.getByRole("button", {name: "Copy reference link", exact: true}).click();
  const referenceLink = await from.evaluate(() => window.metisCopiedLink);
  assert.equal(referenceLink, origin + "/#library=" + sourceId + "&reference=" + id);
  const linked = await browser.newPage();
  await linked.goto(referenceLink);
  assert.equal(await linked.getByLabel("Library ID").inputValue(), sourceId);
  assert.equal(await linked.getByLabel("Access token").inputValue(), "");
  assert.equal(await linked.getByRole("link", {name: "Open in Metis Desktop"}).getAttribute("href"),
    "metis://open?" + new URLSearchParams({library: sourceId, reference: id, origin}));
  await linked.getByLabel("Access token").fill(owner);
  await linked.getByRole("button", {name: "Open library"}).click();
  await linked.getByRole("heading", {name: "Source to share", exact: true}).waitFor();
  await from.getByRole("button", {name: "Read Shared.pdf", exact: true}).click();
  await from.getByRole("button", {name: "Next page", exact: true}).click();
  await from.getByRole("button", {name: "Copy PDF page link", exact: true}).click();
  const pageLink = await from.evaluate(() => window.metisCopiedLink);
  assert.equal(pageLink, referenceLink + "&attachment=" + sha256 + "&page=2");
  await from.getByRole("button", {name: "Copy annotation link", exact: true}).click();
  const noteLink = await from.evaluate(() => window.metisCopiedLink);
  assert.equal(noteLink, pageLink + "&annotation=" + annotationId);
  await linked.goto(pageLink);
  await linked.locator("#annotationList").getByText("Verify the page evidence", {exact: true}).waitFor();
  assert.equal(await linked.getByLabel("Page", {exact: true}).inputValue(), "2");
  await linked.locator("#readerDialog").evaluate(dialog => {
    // Deliver the previous PDF's close event after the next reader has opened.
    dialog.addEventListener("close", event => {
      event.stopImmediatePropagation();
      const deliver = () => {
        if (!dialog.open) return;
        reopened.disconnect();
        dialog.dispatchEvent(new Event("close"));
      };
      const reopened = new MutationObserver(deliver);
      reopened.observe(dialog, {attributeFilter: ["open"]});
      deliver();
    }, {capture: true, once: true});
  });
  await linked.goto(noteLink);
  await linked.locator("#annotationList [aria-current='true']").getByText("Verify the page evidence", {exact: true}).waitFor();
  await from.getByRole("button", {name: "Close reader"}).click();
  const include = from.getByLabel("Include PDF annotations", {exact: true});
  assert.equal(await include.isChecked(), false);
  await include.check();
  const downloaded = from.waitForEvent("download");
  await from.getByRole("button", {name: "Export reference package"}).click();
  const path = join(root, "reference.zip");
  await (await downloaded).saveAs(path);
  await to.getByRole("button", {name: "Bibliography", exact: true}).click();
  await to.getByLabel("Reference package ZIP").setInputFiles(path);
  const uploads = [], receipts = [], transferError = randomUUID();
  await to.route(`**/v1/libraries/${targetId}/receipts/*`, async route => {
    const response = await route.fetch();
    receipts.push({key: new URL(route.request().url()).pathname.split("/").at(-1), status: response.status()});
    await route.fulfill({response});
  });
  await to.route(`**/v1/libraries/${targetId}/reference-packages`, async route => {
    uploads.push(route.request().headers()["idempotency-key"]);
    if (uploads.length === 1) return route.fulfill({status: 500, headers: {"x-metis-error-id": transferError, "retry-after": "2"},
      json: {error: "Internal service error"}});
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    await route.fulfill({status: 502, json: {error: "The upload response was lost."}});
  });
  const updated = viewer.waitForResponse(pageAnnotations);
  await to.getByRole("button", {name: "Import reference package"}).click();
  await to.getByText(`Reference package saved on this device. Metis will retry automatically. Internal service error (error ID ${transferError})`,
    {exact: true}).waitFor();
  const updatedPage = await updated;
  assert.deepEqual((await updatedPage.json()).annotations.map(mark => mark.id), [annotationId]);
  await viewer.clock.resume();
  await viewer.locator("#annotationList").getByText("Verify the page evidence", {exact: true}).waitFor();
  await to.getByText("Reference already present · 1 file added · 1 PDF annotation added", {exact: true}).waitFor();
  assert.match(uploads[0], /^[0-9a-f-]{36}$/);
  assert.deepEqual(uploads, [uploads[0], uploads[0]]);
  assert.deepEqual(receipts, [404, 404, 404, 200].map(status => ({key: uploads[0], status})));
  await to.getByRole("dialog", {name: "Bibliography"}).getByRole("button", {name: "Close"}).click();
  const fieldNoteId = index => "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
  const fieldNote = {attachment: sha256, page: 2, kind: "page-note"};
  for (let n = 0; n < 102; n++) {
    await target.annotations.write(id, fieldNoteId(n), randomUUID(), {baseRevision: 0, ...fieldNote, comment: "Field note " + n});
  }
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  const linkDialog = to.getByRole("dialog", {name: "Reference link", exact: true});
  await linkDialog.getByLabel("Link").fill(pageLink.replace(origin, "https://user:example@another-library.invalid"));
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await linkDialog.getByText("Enter a Metis or Zotero reference, PDF page, or annotation link.", {exact: true}).waitFor();
  await linkDialog.getByLabel("Link").fill(noteLink.replace(origin, "https://another-library.invalid"));
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.locator("#annotationList [aria-current='true']").getByText("Verify the page evidence", {exact: true}).waitFor();
  const annotationList = to.locator("#annotationList");
  const moreAnnotations = to.getByRole("button", {name: "Load more annotations"});
  await moreAnnotations.waitFor();
  const capturedPage = Promise.withResolvers(), releasePage = Promise.withResolvers();
  await to.route(url => url.pathname === `/v1/libraries/${targetId}/items/${id}/annotations` &&
    url.searchParams.get("page") === "2" && !url.searchParams.has("after"), async route => {
    try {
      const response = await route.fetch();
      capturedPage.resolve(await response.json());
      await releasePage.promise;
      await route.fulfill({response});
    } catch (error) { capturedPage.reject(error); throw error; }
  }, {times: 1});
  try {
    await target.annotations.write(id, fieldNoteId(1), randomUUID(), {baseRevision: 1, ...fieldNote, comment: "Edited first batch note"});
    const delayed = await capturedPage.promise;
    assert.ok(delayed.annotations.some(mark => mark.id === fieldNoteId(2)));
    await target.annotations.write(id, fieldNoteId(2), randomUUID(), {baseRevision: 1}, undefined, {remove: true});
    await annotationList.getByText("Field note 2", {exact: true}).waitFor({state: "hidden"});
    await annotationList.evaluate(list => {
      window.metisRestoredDeletedNote = false;
      new MutationObserver(() => {
        if (Array.from(list.querySelectorAll("p")).some(note => note.textContent === "Field note 2")) {
          window.metisRestoredDeletedNote = true;
        }
      }).observe(list, {childList: true});
    });
  } finally { releasePage.resolve(); }
  await annotationList.getByText("Edited first batch note", {exact: true}).waitFor();
  for (const suffix of ["a", "b"]) {
    const inserted = "00000000-0000-4000-8000-00000000000" + suffix;
    await target.annotations.write(id, inserted, randomUUID(), {baseRevision: 0, ...fieldNote, comment: "New field note " + suffix});
  }
  await annotationList.getByText("New field note b", {exact: true}).waitFor();
  assert.equal(await annotationList.getByText("Field note 101", {exact: true}).isVisible(), false);
  await moreAnnotations.click();
  await moreAnnotations.waitFor({state: "hidden"});
  await annotationList.getByText("Field note 101", {exact: true}).waitFor();
  await target.annotations.write(id, fieldNoteId(101), randomUUID(), {baseRevision: 1, ...fieldNote, comment: "Edited later batch note"});
  await annotationList.getByText("Edited later batch note", {exact: true}).waitFor();
  assert.equal(await moreAnnotations.isVisible(), false);
  assert.equal(await to.evaluate(() => window.metisRestoredDeletedNote), false);
  assert.equal(await to.locator("#annotationList").getByText("Verify the page evidence", {exact: true}).count(), 1);
  assert.equal(await to.getByLabel("Page", {exact: true}).inputValue(), "2");
  assert.equal(new URL(to.url()).origin, origin);
  await to.getByRole("button", {name: "Close reader"}).click();
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(pageLink.replace(/page=2$/, "page=99"));
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.getByText("This PDF version has no page 99.", {exact: true}).waitFor();
  assert.equal(await to.locator("#readerSheet").isVisible(), false);
  await to.getByRole("button", {name: "Close reader"}).click();
  await to.getByRole("button", {name: "Team's saved source", exact: true}).click();
  await to.getByRole("button", {name: "Read Supplement.pdf", exact: true}).click();
  await to.getByRole("button", {name: "Next page", exact: true}).click();
  assert.equal(await to.getByLabel("Page", {exact: true}).inputValue(), "2");
  await to.getByRole("button", {name: "Close reader"}).click();

  const portable = randomUUID(), doi = "10.5555/field-guide", ISBN = "0-306-40615-2";
  await source.put(portable, randomUUID(), 0, {type: "book", title: "Field guide to share", DOI: doi.toUpperCase(), ISBN,
    URL: "https://private.example/guide"});
  const {items: [imported]} = await target.importBibliography([{type: "book", title: "Imported field guide", DOI: doi, ISBN}], randomUUID());
  assert.notEqual(imported.id, portable);
  assert.equal(await attach(sourceId, pdf, "Publisher guide.pdf", portable), sha256);
  await target.patch(imported.id, randomUUID(), (await target.get(imported.id)).revision,
    {attachments: [{sha256, name: "Local guide attachment", contentType: "application/octet-stream"}]});
  await from.getByRole("button", {name: "Field guide to share", exact: true}).click();
  await from.getByRole("button", {name: "Copy reference link", exact: true}).click();
  const portableLink = await from.evaluate(() => window.metisCopiedLink);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(new URL(portableLink).hash.slice(1))),
    {library: sourceId, reference: portable, doi, isbn: "9780306406157"});
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(portableLink);
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.getByRole("heading", {name: "Imported field guide", exact: true}).waitFor();
  const duplicateGuide = randomUUID();
  await target.put(duplicateGuide, randomUUID(), 0, {type: "book", title: "Second copy of the guide", DOI: doi});
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(portableLink);
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await linkDialog.getByText("The link matches multiple references in this library", {exact: true}).waitFor();
  await linkDialog.getByRole("button", {name: "Close", exact: true}).click();
  await target.setTrash(duplicateGuide, randomUUID(), {baseRevision: 1, trashed: true});
  await from.getByLabel("Include PDF annotations", {exact: true}).uncheck();
  const portableDownload = from.waitForEvent("download");
  await from.getByRole("button", {name: "Export reference package"}).click();
  const guidePackage = join(root, "field-guide.zip");
  await (await portableDownload).saveAs(guidePackage);
  await to.getByRole("button", {name: "Bibliography", exact: true}).click();
  await to.getByLabel("Reference package ZIP").setInputFiles(guidePackage);
  await to.getByRole("button", {name: "Import reference package"}).click();
  await to.getByText(/^Matched an existing reference · 0 files added/).waitFor();
  await to.getByRole("dialog", {name: "Bibliography"}).getByRole("button", {name: "Close"}).click();
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(origin + "/#" + new URLSearchParams({
    library: sourceId, reference: portable, attachment: sha256, page: "2"
  }));
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.locator("#readerSheet").waitFor({state: "visible"});
  assert.equal(await to.getByLabel("Page", {exact: true}).inputValue(), "2");
  await to.getByRole("heading", {name: "Imported field guide", exact: true}).waitFor();
  await to.getByRole("button", {name: "Close reader"}).click();
  await to.getByRole("button", {name: "Read Local guide attachment", exact: true}).waitFor();
  await to.getByRole("button", {name: "Team's saved source", exact: true}).click();
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(origin + "/#library=" + sourceId + "&reference=" + portable);
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.getByRole("heading", {name: "Imported field guide", exact: true}).waitFor();

  const webReference = randomUUID(), webUrl = "https://publisher.example/guide?view=notes";
  await source.put(webReference, randomUUID(), 0, {type: "webpage", title: "Publisher's field notes", URL: webUrl + "#notes"});
  await target.importBibliography([
    {type: "webpage", title: "Imported web capture", URL: webUrl, DOI: "10.5555/enriched-field-notes"},
    {type: "chapter", title: "A chapter on the same publisher page", URL: webUrl}
  ], randomUUID());
  await from.getByRole("button", {name: "Publisher's field notes", exact: true}).click();
  await from.getByRole("button", {name: "Copy reference link", exact: true}).click();
  await from.waitForFunction(previous => window.metisCopiedLink !== previous, portableLink);
  const webLink = await from.evaluate(() => window.metisCopiedLink);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(new URL(webLink).hash.slice(1))), {library: sourceId, reference: webReference,
    urlDigest: createHash("sha256").update(webUrl).digest("hex"), type: "webpage"});
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(webLink);
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.getByRole("heading", {name: "Imported web capture", exact: true}).waitFor();

  const earlier = randomUUID(), retained = randomUUID();
  await target.put(earlier, randomUUID(), 0, {type: "book", title: "Earlier copy of the shared source"});
  await target.put(retained, randomUUID(), 0, {type: "book", title: "Latest record for the shared source"});
  const {revision} = await target.get(id);
  await target.markDuplicate(earlier, randomUUID(), {baseRevision: 1, target: id, targetRevision: revision});
  await target.markDuplicate(id, randomUUID(), {baseRevision: revision, target: retained, targetRevision: 1});
  await to.goto(origin + "/#" + new URLSearchParams({library: targetId, reference: earlier, attachment: sha256, page: "2"}));
  await to.locator("#annotationList").getByText("Field note 0", {exact: true}).waitFor();
  await to.getByRole("button", {name: "Load more annotations"}).click();
  await to.locator("#annotationList").getByText("Verify the page evidence", {exact: true}).waitFor();
  assert.equal(await to.getByLabel("Page", {exact: true}).inputValue(), "2");
  await to.getByRole("button", {name: "Close reader"}).click();
  await to.getByRole("button", {name: "Latest record for the shared source", exact: true}).click();
  const archivedPdfs = to.getByLabel("Include PDFs from archived duplicates", {exact: true});
  assert.equal(await archivedPdfs.isChecked(), false);
  const archivedMarks = to.getByLabel("Include PDF annotations", {exact: true});
  await archivedMarks.waitFor({state: "visible"});
  await archivedPdfs.check();
  await archivedMarks.check();
  const archivedDownload = to.waitForEvent("download");
  const packageResponse = to.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/items/${retained}/package`));
  await to.getByRole("button", {name: "Export reference package"}).click();
  const response = await packageResponse;
  assert.equal(new URL(response.url()).searchParams.get("archivedPdfs"), "true");
  assert.equal(new URL(response.url()).searchParams.get("annotations"), "true");
  assert.equal(response.headers()["x-metis-reference-package-archived-pdfs"], "true");
  assert.equal((await archivedDownload).suggestedFilename(), `metis-reference-${retained}.zip`);

  const archived = await target.get(id);
  const restored = await target.setTrash(id, randomUUID(), {baseRevision: archived.revision, trashed: false});
  const detached = await target.patch(id, randomUUID(), restored.revision,
    {attachments: archived.data.attachments.filter(file => file.sha256 !== sha256)});
  const attached = await attach(targetId, pdf, "Retained copy.pdf", retained);
  assert.equal(attached, sha256);
  await target.markDuplicate(id, randomUUID(), {baseRevision: detached.revision, target: retained, targetRevision: (await target.get(retained)).revision});
  await to.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
    value: {writeText: async value => { window.metisCopiedLink = value; }}}));
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(noteLink);
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  const borrowedAnnotation = to.locator("#annotationList [aria-current='true']");
  await borrowedAnnotation.getByText("Verify the page evidence", {exact: true}).waitFor();
  assert.equal(await to.getByLabel("Page", {exact: true}).inputValue(), "2");
  assert.equal(await to.getByRole("button", {name: "Add page note", exact: true}).isVisible(), false);
  await to.getByRole("button", {name: "Copy PDF page link", exact: true}).click();
  const copiedPage = new URL(await to.evaluate(() => window.metisCopiedLink));
  assert.equal(new URLSearchParams(copiedPage.hash.slice(1)).get("reference"), retained);
  await borrowedAnnotation.getByRole("button", {name: "Copy annotation link", exact: true}).click();
  const copiedMark = new URL(await to.evaluate(() => window.metisCopiedLink));
  const markParameters = new URLSearchParams(copiedMark.hash.slice(1));
  assert.equal(markParameters.get("reference"), id);
  assert.equal(markParameters.get("annotation"), annotationId);

  await to.getByRole("button", {name: "Close reader"}).click();
  const latest = randomUUID(), unrelated = randomUUID();
  const current = await target.get(retained);
  await target.put(latest, randomUUID(), 0, {type: "book", title: "Current shared reference"});
  await target.put(unrelated, randomUUID(), 0, {type: "book", title: "Unrelated record with the same PDF"});
  await attach(targetId, pdf, "Unrelated copy.pdf", unrelated);
  await target.markDuplicate(retained, randomUUID(), {baseRevision: current.revision, target: latest, targetRevision: 1});
  await to.getByRole("button", {name: "Open reference link", exact: true}).click();
  await linkDialog.getByLabel("Link").fill(origin + "/#" + new URLSearchParams({library: targetId, reference: latest, attachment: sha256, page: "2"}));
  await linkDialog.getByRole("button", {name: "Open in this library"}).click();
  await to.getByRole("heading", {name: "Retained copy.pdf", exact: true}).waitFor();
  await to.waitForFunction(() => document.getElementById("readerPage").value === "2");
});

test("a saved DOI can import a PubMed Central PDF and open it from the reference inspector", {timeout: 30000}, async t => {
  const [scope, owner, id] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-pmc-browser-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const doi = "10.5555/pmc-browser", versionedId = "PMC123456.2";
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const name = versionedId + ".pdf";
  const source = {versionedId, checksum: createHash("md5").update(pdf).digest("hex"), license: "CC BY-SA",
    manuscript: true, retracted: false, articleUrl: "https://pmc.ncbi.nlm.nih.gov/articles/" + versionedId + "/"};
  await library.put(id, randomUUID(), 0, {title: "Repository paper", type: "article-journal", DOI: doi});
  const pmc = {
    async lookup(value) { assert.equal(value, doi); return {doi, results: [source]}; },
    async download(selection) {
      assert.deepEqual(selection, {doi, versionedId, checksum: source.checksum});
      return {source, name, body: Readable.from([pdf])};
    }
  };
  const server = apiServer(scopeId => scopeId === scope ? context : null, {ready: library.ready, pmc, provider: null, discover: null});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(owner);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "Repository paper", exact: true}).click();
  await page.getByRole("button", {name: "Find PDFs in PubMed Central"}).click();
  await page.getByText("CC BY-SA · Author manuscript", {exact: true}).waitFor();
  await page.getByRole("button", {name: "Attach " + versionedId}).click();
  const provenance = page.getByRole("link", {name: "PubMed Central · CC BY-SA"});
  await provenance.waitFor();
  assert.equal(await provenance.getAttribute("href"), source.articleUrl);
  assert.equal(await page.locator("#researchFile").inputValue(), createHash("sha256").update(pdf).digest("hex"));
  await page.getByRole("button", {name: "Read " + name, exact: true}).click();
  await page.getByRole("button", {name: "Next page", exact: true}).click();
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "2");
});

test("an editor can choose an arXiv edition and import it after the upstream pacing interval", {timeout: 30000}, async t => {
  const [scope, owner, item] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-arxiv-browser-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const preprint = "2201.04182";
  const edition = {versionedId: preprint + "v2", license: "CC BY 4.0",
    articleUrl: "https://arxiv.org/abs/" + preprint + "v2", licenseUrl: "https://creativecommons.org/licenses/by/4.0/"};
  const bytes = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  await library.put(item, randomUUID(), 0, {title: "arXiv paper", type: "article-journal", URL: "https://arxiv.org/abs/" + preprint + "v1"});
  const editor = await library.members.issue({name: "Editor", role: "editor"});
  let downloads = 0;
  const arxiv = {
    async lookup(id, version) { assert.equal(id, preprint); assert.equal(version, 2); return edition; },
    async download(source, _cancel, _maxBytes, consume) {
      assert.equal(source.versionedId, edition.versionedId);
      if (++downloads === 1) throw new ApiError(429, "arXiv requests are paced", {retryAfter: 1});
      return consume("arXiv " + source.versionedId + ".pdf", Readable.from([bytes]));
    }
  };
  const server = apiServer(id => id === scope ? context : null, {ready: library.ready, arxiv, provider: null, discover: null});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(editor.token);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "arXiv paper", exact: true}).click();
  await page.getByLabel("arXiv version (optional)").fill("2");
  await page.getByRole("button", {name: "Find arXiv PDF"}).click();
  await page.getByRole("button", {name: "Attach " + edition.versionedId}).click();
  await page.getByText("arXiv requests are paced. Import resumes in 1 second.", {exact: true}).waitFor();
  const link = page.locator("#files").getByRole("link", {name: "arXiv " + edition.versionedId + " · CC BY 4.0"});
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), edition.articleUrl);
  assert.equal(downloads, 2);
  await page.getByRole("button", {name: "Read arXiv " + edition.versionedId + ".pdf", exact: true}).click();
  await page.getByRole("button", {name: "Next page", exact: true}).click();
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "2");
});

test("institutional sign-in resumes offline notes and recovers a committed package after a session ends", {timeout: 40000}, async t => {
  const issuer = await testIssuer(t);
  const [scope, owner, item] = Array.from({length: 3}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-oidc-browser-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  await library.put(item, randomUUID(), 0, {type: "book", title: "Shared institutional reference"});
  const context = libraryContext(library, scope, tokenDigest(owner), files);
  // Give the browser a concrete public origin before constructing the application.
  const gateway = createServer();
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const origin = "http://127.0.0.1:" + gateway.address().port;
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null,
    identitySettings: oidcSettings(issuer.settings(origin))});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  gateway.on("request", (...args) => server.emit("request", ...args));
  gateway.on("upgrade", (...args) => server.emit("upgrade", ...args));
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.shutdown();
    await new Promise(resolve => gateway.close(resolve));
    await library.close();
    await rm(files, {recursive: true, force: true});
  });
  const admin = await browser.newPage();
  await admin.goto(origin);
  await admin.getByLabel("Library ID").fill(scope);
  await admin.getByLabel("Access token").fill(owner);
  await admin.getByRole("button", {name: "Open library"}).click();
  async function grant() {
    await admin.getByRole("button", {name: "Team access"}).click();
    await admin.getByLabel("Credential label").fill("Field researcher");
    await admin.getByLabel("Role", {exact: true}).selectOption("editor");
    await admin.getByLabel("Institutional account subject", {exact: false}).fill(issuer.state.subject);
    await admin.getByRole("button", {name: "Create credential"}).click();
    await admin.getByText("Institutional access granted.", {exact: true}).waitFor();
    assert.equal(await admin.getByLabel("Copy this token now").isVisible(), false);
    await admin.getByRole("button", {name: "Close", exact: true}).click();
  }
  await grant();

  const editor = await browser.newPage();
  async function signIn() {
    await editor.getByLabel("Library ID").fill(scope);
    await editor.getByRole("button", {name: "Sign in with your institution"}).click();
    await editor.getByRole("heading", {name: "Shared institutional reference", exact: true}).waitFor();
  }
  const referenceLink = origin + "/#library=" + scope + "&reference=" + item;
  await editor.goto(referenceLink);
  assert.equal(await editor.getByLabel("Library ID").inputValue(), scope);
  await signIn();
  assert.equal(editor.url(), referenceLink);
  await admin.getByRole("button", {name: "Shared institutional reference", exact: true}).click();
  await admin.getByText("Viewing with Field researcher", {exact: true}).waitFor();
  assert.ok((await editor.context().cookies()).some(cookie => cookie.name === "__Host-metis-session" && cookie.httpOnly && cookie.secure));
  assert.ok(!(await editor.evaluate(() => document.cookie)).includes("metis-session"));
  assert.equal(await editor.getByRole("button", {name: "Team access"}).isVisible(), false);

  const pdf = fileURLToPath(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  await editor.getByLabel("PDF file").setInputFiles(pdf);
  await editor.getByRole("button", {name: "Attach PDF", exact: true}).click();
  await editor.getByRole("button", {name: "Read wonderland_short.pdf", exact: true}).click();
  await editor.getByRole("button", {name: "Next page", exact: true}).click();
  assert.equal(await editor.getByLabel("Page", {exact: true}).inputValue(), "2");
  await editor.getByRole("button", {name: "Close reader", exact: true}).click();

  const note = editor.getByLabel("Shared note", {exact: true});
  await note.fill("Institutional field notes");
  await admin.waitForFunction(() => document.querySelector("#note").value === "Institutional field notes");
  await editor.reload();
  await editor.getByRole("heading", {name: "Shared institutional reference", exact: true}).waitFor();
  await editor.waitForFunction(() => document.querySelector("#note").value === "Institutional field notes");
  await editor.context().setOffline(true);
  await note.fill("Institutional field notes and an offline addition");
  const pending = editor.getByRole("heading", {name: "Pending shared notes"});
  await pending.waitFor();
  await admin.getByRole("button", {name: "Team access"}).click();
  admin.once("dialog", dialog => dialog.accept());
  await admin.getByRole("button", {name: "Revoke Field researcher", exact: true}).click();
  await admin.getByText("Field researcher · editor · Institution · Revoked").waitFor();
  await admin.getByRole("button", {name: "Close", exact: true}).click();
  await editor.context().setOffline(false);
  await editor.reload();
  await pending.waitFor();
  const recovery = editor.waitForEvent("download");
  await editor.getByRole("button", {name: "Download note", exact: true}).click();
  assert.equal(await readFile(await (await recovery).path(), "utf8"), "Institutional field notes and an offline addition");
  assert.equal(await editor.getByRole("heading", {name: "Library", exact: true}).isVisible(), false);

  await grant();
  await signIn();
  await pending.waitFor({state: "hidden"});
  await admin.waitForFunction(() => document.querySelector("#note").value === "Institutional field notes and an offline addition");

  const importedId = randomUUID();
  const archive = new yazl.ZipFile();
  archive.addBuffer(Buffer.from(JSON.stringify({version: 1, files: [],
    reference: {id: importedId, type: "book", title: "Transfer committed before sign-in ended"}})), "reference.json");
  archive.end();
  const zip = await buffer(archive.outputStream);
  const base = origin + "/v1/libraries/" + scope;
  let posts = 0, key, committed;
  await editor.route(base + "/reference-packages", async route => {
    assert.equal(++posts, 1);
    const headers = route.request().headers();
    key = headers["idempotency-key"];
    const response = await route.fetch();
    assert.equal(response.status(), 201, await response.text());
    committed = await response.json();
    await library.members.closeSession(headers["x-metis-session"]);
    await route.abort("connectionreset");
  });
  await editor.getByRole("button", {name: "Bibliography", exact: true}).click();
  const transfer = editor.getByRole("dialog", {name: "Bibliography"});
  await transfer.getByLabel("Reference package ZIP").setInputFiles({name: "Session transfer.zip", mimeType: "application/zip", buffer: zip});
  await Promise.all([
    editor.waitForResponse(response => key && response.url().endsWith("/receipts/" + key) && response.status() === 401),
    transfer.getByRole("button", {name: "Import reference package"}).click()
  ]);
  await transfer.getByText("Sign in again to resume importing this reference package.", {exact: true}).waitFor();
  await transfer.getByRole("button", {name: "Close", exact: true}).click();
  const packages = editor.getByRole("region", {name: "Pending reference packages"});
  await packages.getByText("Session transfer.zip · Sign in again to resume", {exact: true}).waitFor();
  await packages.getByRole("button", {name: "Retry package imports"}).waitFor({state: "hidden"});

  await editor.reload();
  const [recovered] = await Promise.all([
    editor.waitForResponse(response => response.url().endsWith("/receipts/" + key) && response.ok()),
    signIn()
  ]);
  assert.deepEqual(await recovered.json(), committed);
  await packages.waitFor({state: "hidden"});
  assert.equal(posts, 1);
  assert.equal((await library.get(importedId)).revision, 1);

  await editor.getByRole("button", {name: "Disconnect", exact: true}).click();
  await editor.getByRole("button", {name: "Sign in with your institution", exact: true}).waitFor();
  assert.ok(!(await editor.context().cookies()).some(cookie => cookie.name === "__Host-metis-session"));
});

test("a reference shows other viewers and clears their presence when they leave", {timeout: 30000}, async t => {
  const [scope, owner, inCommon, another] = Array.from({length: 4}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await library.members.issue({name: "Field reviewer", role: "reader"});
  await library.put(inCommon, randomUUID(), 0, {type: "book", title: "Shared reference"});
  await library.put(another, randomUUID(), 0, {type: "book", title: "Separate reference"});
  const server = api(library, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const browser = await chromium.launch();
  try {
    async function pageFor(token) {
      const page = await browser.newPage();
      await page.goto("http://127.0.0.1:" + server.address().port);
      await page.getByLabel("Library ID").fill(scope);
      await page.getByLabel("Access token").fill(token);
      await page.getByRole("button", {name: "Open library"}).click();
      await page.getByRole("button", {name: "Shared reference", exact: true}).click();
      return page;
    }
    const editor = await pageFor(owner), peer = await pageFor(reader.token);
    const badge = editor.getByText("Viewing with Field reviewer", {exact: true});
    await badge.waitFor();
    await peer.getByText("Viewing with Installation owner", {exact: true}).waitFor();
    await peer.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {configurable: true, value: "hidden"});
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await badge.waitFor({state: "hidden"});
    await peer.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await badge.waitFor();
    await peer.getByRole("button", {name: "Separate reference", exact: true}).click();
    await badge.waitFor({state: "hidden"});
    await peer.getByRole("button", {name: "Shared reference", exact: true}).click();
    await badge.waitFor();
    await peer.close();
    await badge.waitFor({state: "hidden"});
  } finally {
    await browser.close();
  }
});

test("duplicate review archives and restores copies while a collaborator sees the groups update", {timeout: 60000}, async t => {
  const [scope, token, retained, duplicate] = Array.from({length: 4}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await library.members.issue({name: "Catalogue reader", role: "reader"});
  const editor = await library.members.issue({name: "Catalogue agent", role: "editor"});
  await library.put(retained, randomUUID(), 0, {type: "book", title: "Library edition", ISBN: "9780306406157"});
  await library.put(duplicate, randomUUID(), 0, {type: "book", title: "Imported edition", ISBN: "0306406152"});
  const server = api(library, scope, token, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); });
  const browser = await chromium.launch();
  const agent = new Client({name: "catalogue-agent-test", version: "1.0.0"}, {versionNegotiation: {mode: "modern"}});
  const origin = "http://127.0.0.1:" + server.address().port;
  const liveChanges = [];
  try {
    async function open(credential) {
      const page = await browser.newPage();
      if (credential === reader.token) page.on("websocket", socket => {
        if (!new URL(socket.url()).pathname.endsWith("/events")) return;
        socket.on("framereceived", ({payload}) => {
          const message = JSON.parse(payload.toString());
          if (message.type === "changes") liveChanges.push(...message.changes);
        });
      });
      await page.goto(origin);
      await page.getByLabel("Library ID").fill(scope);
      await page.getByLabel("Access token").fill(credential);
      await page.getByRole("button", {name: "Open library"}).click();
      await page.getByRole("button", {name: "Duplicates", exact: true}).click();
      const dialog = page.getByRole("dialog", {name: "Duplicates"});
      await dialog.getByLabel("Match by").selectOption("isbn");
      return {page, dialog};
    }
    const owner = await open(token), collaborator = await open(reader.token);
    for (const {dialog} of [owner, collaborator]) {
      await dialog.getByRole("button", {name: / · 2 references$/}).click();
      await dialog.getByRole("button", {name: "Open Imported edition"}).waitFor();
    }
    assert.equal(await collaborator.dialog.getByRole("button", {name: "Archive Imported edition"}).count(), 0);
    const archive = owner.dialog.getByRole("button", {name: "Archive Imported edition"});
    assert.equal(await archive.isDisabled(), true);
    await owner.dialog.getByRole("radio", {name: "Keep Library edition"}).check();
    await archive.click();
    await owner.dialog.getByText("Duplicate archived.", {exact: true}).waitFor();
    await collaborator.dialog.getByText("No matches for this identifier type.", {exact: true}).waitFor();

    await owner.dialog.getByRole("button", {name: "Close", exact: true}).click();
    await owner.page.getByRole("button", {name: "Trash", exact: true}).click();
    const archived = owner.page.getByRole("button", {name: "Imported edition · Duplicate", exact: true});
    await archived.click();
    await owner.page.getByRole("button", {name: "Open retained reference"}).click();
    await owner.page.getByRole("heading", {name: "Library edition", exact: true}).waitFor();
    await archived.click();
    await owner.page.getByRole("button", {name: "Restore reference"}).click();
    await owner.page.getByText("Reference restored.", {exact: true}).waitFor();
    await collaborator.dialog.getByRole("button", {name: / · 2 references$/}).waitFor();

    await agent.connect(new StdioClientTransport({command: process.execPath,
      args: [fileURLToPath(new URL("../agents/stdio.mjs", import.meta.url))], env: {
        METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: scope, METIS_TOKEN: editor.token
      }}));
    async function callAgent(name, args) {
      const result = await agent.callTool({name, arguments: args});
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    }
    const {groups: [group]} = await callAgent("list_duplicate_groups", {kind: "isbn"});
    assert.equal(group.identifier, "9780306406157");
    const {items} = await callAgent("list_duplicate_group_references", {kind: "isbn", key: group.key});
    const archiveReceipt = await callAgent("archive_duplicate", {id: duplicate, target: retained,
      baseRevision: items.find(item => item.id === duplicate).revision,
      targetRevision: items.find(item => item.id === retained).revision, idempotencyKey: randomUUID()});
    await collaborator.dialog.getByText("No matches for this identifier type.", {exact: true}).waitFor();
    assert.deepEqual(liveChanges.find(change => change.cursor === archiveReceipt.cursor), archiveReceipt);
    const restoreReceipt = await callAgent("set_reference_trash", {id: duplicate, baseRevision: archiveReceipt.revision,
      trashed: false, idempotencyKey: randomUUID()});
    await collaborator.dialog.getByRole("button", {name: / · 2 references$/}).waitFor();
    assert.deepEqual(liveChanges.find(change => change.cursor === restoreReceipt.cursor), restoreReceipt);
  } finally {
    await Promise.all([agent.close(), browser.close()]);
  }
});

test("metadata review keeps unselected fields and checks edits made while the evidence is open", {timeout: 60000}, async t => {
  const scope = randomUUID(), owner = randomUUID(), id = randomUUID();
  const files = await mkdtemp(join(tmpdir(), "metis-metadata-review-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const director = [{given: "Akira", family: "Mori"}];
  const printedCredit = "Directed by Akira Mori";
  const model = createServer(async (req, res) => {
    const prompt = JSON.parse(Buffer.concat(await req.toArray()));
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const passage = passages.find(({text}) => text.includes("Zotero"));
    const content = JSON.stringify({findings: [
      {field: "title", claim: "Tool name", value: "Zotero"},
      {field: "publisher", claim: "Publisher candidate", value: "Candidate Press",
        evidence: [{passage: passage.id, quote: "Candidate Press"}]},
      {field: "director", claim: "Director credit", value: director, evidence: [{passage: passage.id, quote: printedCredit}]}
    ]});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "metadata-fixture"}));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const provider = {url: new URL("http://127.0.0.1:" + model.address().port), model: "metadata-fixture"};
  const server = api(db, scope, owner, files, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await db.close();
    await new Promise(resolve => model.close(resolve));
    await rm(files, {recursive: true, force: true});
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const bytes = textPdf(["Zotero. " + printedCredit + ". Published by Candidate Press."]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha256, {
    method: "PUT", headers: {authorization: "Bearer " + owner, "content-type": "application/octet-stream"}, body: bytes
  });
  assert.equal(upload.status, 200);
  await db.put(id, randomUUID(), 0, {type: "motion_picture", title: "Captured reference", publisher: "Current Press",
    director: [{literal: "Current director"}],
    attachments: [{sha256, name: "source.pdf", contentType: "application/pdf"}]});
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const submissions = [];
    await page.route(origin + "/v1/libraries/" + scope + "/jobs", async route => {
      submissions.push(route.request().headers()["idempotency-key"]);
      if (submissions.length > 1) return route.continue();
      assert.equal((await route.fetch()).status(), 202);
      await route.abort("failed");
    });
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(owner);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: "Captured reference", exact: true}).click();
    await page.getByText("Identifiers and link", {exact: true}).click();
    const url = page.getByLabel("URL", {exact: true});
    const draft = "https://example.org/guide";
    await url.fill(draft);
    await page.getByRole("combobox", {name: "Task", exact: true}).selectOption("parse");
    await page.getByRole("button", {name: "Run analysis", exact: true}).click();
    await page.locator("#researchState").getByText("Waiting for the library to reconnect…", {exact: true}).waitFor();
    await page.getByRole("button", {name: "Review extracted fields", exact: true}).click();
    assert.equal(submissions.length, 2);
    assert.deepEqual((await db.jobs.list()).jobs.map(job => job.id), [submissions[0]]);
    assert.equal(submissions[0], submissions[1]);
    const dialog = page.getByRole("dialog", {name: "Review extracted fields"});
    const suggested = dialog.getByRole("radio", {name: "Zotero", exact: true});
    const directorGroup = dialog.getByRole("group", {name: "Directors", exact: true});
    const suggestedDirector = directorGroup.getByRole("radio", {name: "Akira Mori", exact: true});
    await suggested.check();
    assert.equal(await directorGroup.getByText(printedCredit, {exact: true}).isVisible(), true);
    assert.equal(await directorGroup.getByRole("radio", {name: "Keep current · Current director"}).isChecked(), true);
    await suggestedDirector.check();
    assert.equal((await db.get(id)).data.title, "Captured reference");
    assert.deepEqual((await db.get(id)).data.director, [{literal: "Current director"}]);
    await dialog.getByText("Exact text match", {exact: true}).waitFor();
    assert.equal(await dialog.getByRole("radio", {name: "Keep current · Current Press"}).isChecked(), true);
    await dialog.getByRole("group", {name: "Title", exact: true}).getByRole("button", {name: "Read page 1"}).click();
    await page.getByRole("dialog", {name: "source.pdf"}).locator("#readerSheet").waitFor({state: "visible"});
    await page.getByRole("button", {name: "Close reader"}).click();

    await db.patch(id, randomUUID(), 1, {title: "Coauthor correction"});
    const approve = dialog.getByRole("button", {name: "Approve selected fields"});
    await approve.click();
    await dialog.getByText("The reference changed. Compare the current fields and choose your proposals again.").waitFor();
    assert.equal(await dialog.getByRole("radio", {name: "Keep current · Coauthor correction"}).isChecked(), true);
    assert.equal(await approve.isDisabled(), true);
    await suggested.check();
    await suggestedDirector.check();
    await approve.click();
    await dialog.getByText("Fields approved.", {exact: true}).waitFor();
    assert.equal((await db.get(id)).data.title, "Zotero");
    assert.equal((await db.get(id)).data.publisher, "Current Press");
    assert.deepEqual((await db.get(id)).data.director, director);
    await dialog.getByRole("button", {name: "Close", exact: true}).click();
    assert.equal(await url.inputValue(), draft);
    await page.getByRole("button", {name: "Save reference", exact: true}).click();
    await page.getByText("Reference saved.", {exact: true}).waitFor();
    const final = await db.get(id);
    assert.equal(final.revision, 4);
    assert.equal(final.data.URL, draft);
    assert.equal(final.data.title, "Zotero");
    assert.deepEqual(final.data.director, director);
  } finally {
    await browser.close();
  }
});

test("research workspace reuses a cancellation key after the response is lost", {timeout: 30000}, async t => {
  const [scope, owner, item] = Array.from({length: 3}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const server = apiServer(id => id === scope ? libraryContext(library, scope, tokenDigest(owner), "/unused") : null,
    {ready: async () => true, provider: null, discover: null});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.shutdown();
    await library.close();
  });
  const sha256 = "e".repeat(64);
  await library.put(item, randomUUID(), 0, {type: "report", title: "Queued survey", attachments: [{sha256}]});
  const job = await library.jobs.submit(randomUUID(), {mode: "extract", sources: [{itemId: item, sha256}]});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const jobUrl = `${origin}/v1/libraries/${scope}/jobs/${job.id}`;
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.routeWebSocket(url => url.pathname === `/v1/libraries/${scope}/events`, route => route.close());
  const keys = [];
  await page.route(jobUrl, async route => {
    if (route.request().method() !== "DELETE") return route.continue();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length !== 1) return route.continue();
    const accepted = await route.fetch();
    assert.equal((await accepted.json()).state, "cancelled");
    await route.fulfill({status: 503, json: {error: "The cancellation response was lost"}});
  });
  await page.goto(origin);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(owner);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "Research workspace"}).click();
  const workspace = page.getByRole("dialog", {name: "Research workspace"});
  await workspace.getByRole("button", {name: "Extract text · Queued survey"}).click();
  const cancel = workspace.getByRole("button", {name: "Cancel job"});
  await cancel.click();
  await workspace.getByText("The cancellation response was lost", {exact: true}).waitFor();
  const retried = await library.jobs.retry(job.id, undefined, undefined, randomUUID());
  assert.equal(retried.state, "queued");

  const cancellation = () => page.waitForResponse(response => response.url() === jobUrl && response.request().method() === "DELETE");
  const replay = cancellation();
  await cancel.click();
  assert.equal((await (await replay).json()).state, "queued");
  assert.match(keys[0], /^[a-f0-9-]{36}$/);
  assert.equal(keys[1], keys[0]);
  const next = cancellation();
  await cancel.click();
  assert.equal((await (await next).json()).state, "cancelled");
  assert.notEqual(keys[2], keys[1]);
});

test("research workspace analyses two PDFs and shares durable page-linked findings", {timeout: 60000}, async t => {
  const scope = randomUUID(), owner = randomUUID();
  const files = await mkdtemp(join(tmpdir(), "metis-research-workspace-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await db.members.issue({name: "Evidence reviewer", role: "reader"});
  const publication = Promise.withResolvers();
  const question = "What do the two sources contribute?";
  const comparison = "Both sources contributed evidence.";
  const printedQuote = "cite, and share your research sources.";
  const scanQuote = "the archive opened in 1974";
  const partialScanQuote = "rchive opened in 1974";
  let requests = 0;
  const model = createServer(async (req, res) => {
    requests++;
    const prompt = JSON.parse(Buffer.concat(await req.toArray()));
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const quotes = [printedQuote, scanQuote];
    const supporting = quotes.map((quote, index) => passages.find(passage => passage.id.startsWith("s" + index) && passage.text.includes(quote)));
    await publication.promise;
    if (!supporting.every(Boolean)) {
      res.statusCode = 422;
      res.end();
      return;
    }
    const evidence = supporting.map((passage, index) => ({passage: passage.id, quote: quotes[index]}));
    evidence.push({passage: supporting[1].id, quote: partialScanQuote});
    const content = JSON.stringify({findings: [{claim: comparison, evidence}]});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "workspace-fixture"}));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const provider = {url: new URL("http://127.0.0.1:" + model.address().port), model: "workspace-fixture"};
  const server = api(db, scope, owner, files, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    publication.resolve();
    await server.shutdown();
    await db.close();
    await new Promise(resolve => model.close(resolve));
    await rm(files, {recursive: true, force: true});
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const records = [];
  for (const [title, fixture] of [["Reference guide", "../../test/tests/data/test.pdf"], ["Archive scan", "../fixtures/mixed-scan.pdf"]]) {
    const bytes = await readFile(new URL(fixture, import.meta.url));
    const name = fixture.slice(fixture.lastIndexOf("/") + 1);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const uploaded = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha256, {
      method: "PUT", headers: {authorization: "Bearer " + owner, "content-type": "application/octet-stream"}, body: bytes
    });
    assert.equal(uploaded.status, 200);
    const id = randomUUID();
    await db.put(id, randomUUID(), 0, {type: "document", title, attachments: [{sha256, name, contentType: "application/pdf"}]});
    records.push({id, title, sha256});
  }
  const browser = await chromium.launch();
  try {
    async function open(page, token) {
      await page.goto(origin);
      await page.getByLabel("Library ID").fill(scope);
      await page.getByLabel("Access token").fill(token);
      await page.getByRole("button", {name: "Open library"}).click();
      await page.getByRole("button", {name: "Research workspace", exact: true}).waitFor();
    }
    const researcher = await browser.newPage(), reviewer = await browser.newPage();
    await reviewer.clock.install();
    await open(researcher, owner);
    await open(reviewer, reader.token);
    await researcher.getByRole("button", {name: "Team access"}).click();
    const access = researcher.getByRole("dialog", {name: "Team access"});
    await access.getByText("Research policy", {exact: true}).click();
    await access.getByLabel("Inference provider").selectOption("local");
    await access.getByLabel("Daily inference request limit").fill("1");
    const savePolicy = access.getByRole("button", {name: "Save research policy"});
    await savePolicy.click();
    await access.getByText(/0 of 1 inference requests admitted today/).waitFor();
    assert.equal(await savePolicy.evaluate(button => document.activeElement === button), true);
    await access.getByRole("button", {name: "Close", exact: true}).click();
    const workspace = page => page.getByRole("dialog", {name: "Research workspace"});
    await reviewer.getByRole("button", {name: "Research workspace", exact: true}).click();
    await workspace(reviewer).getByText("No research jobs yet.").waitFor();
    assert.equal(await workspace(reviewer).getByRole("button", {name: "Run research"}).count(), 0);
    for (const source of records) {
      await researcher.getByRole("button", {name: source.title, exact: true}).click();
      await researcher.getByRole("button", {name: "Add PDF to research workspace"}).click();
    }
    const guidePin = {...records[0]};
    await db.patch(guidePin.id, randomUUID(), 1, {title: "Earlier reference guide", attachments: []});
    records[0].id = randomUUID();
    await db.put(records[0].id, randomUUID(), 0, {type: "document", title: guidePin.title,
      attachments: [{sha256: guidePin.sha256, name: "test.pdf", contentType: "application/pdf"}]});
    await researcher.getByRole("button", {name: "Research workspace", exact: true}).click();
    await workspace(researcher).getByLabel("Research question").fill(question);
    await workspace(researcher).getByRole("button", {name: "Run research"}).click();
    const opened = workspace(reviewer).getByRole("button", {name: question, exact: true});
    await opened.click();
    const jobState = workspace(reviewer).locator("#researchJobState");
    await jobState.getByText("running", {exact: true}).waitFor();
    let interruptedReads = 0, outage = true;
    await reviewer.route(origin + "/v1/libraries/" + scope + "/jobs/*", route => {
      if (!outage) return route.continue();
      interruptedReads++;
      return route.fulfill({status: 503, headers: {"retry-after": "1"}, json: {error: "Library database is temporarily unavailable"}});
    });
    publication.resolve();
    const reconnecting = workspace(reviewer).locator("#workspaceResearchConnection");
    await reconnecting.getByText("Waiting for the library to reconnect…", {exact: true}).waitFor();
    assert.equal(await jobState.textContent(), "running");
    outage = false;
    await workspace(reviewer).getByText(comparison, {exact: false}).waitFor();
    assert.equal(await reconnecting.textContent(), "");
    assert.ok(interruptedReads > 0);
    assert.equal(await workspace(reviewer).getByRole("button", {name: "Cancel job"}).count(), 0);
    assert.equal(await workspace(reviewer).getByRole("button", {name: "Save as page note"}).count(), 0);
    await workspace(reviewer).getByRole("button", {name: /^Read Reference guide, page /}).click();
    const reviewingPdf = reviewer.getByRole("dialog", {name: "test.pdf", exact: true});
    const reviewing = response => new URL(response.url()).pathname.endsWith("/items/" + records[0].id + "/annotations");
    await reviewingPdf.locator("#readerSheet").waitFor({state: "visible"});
    const marks = reviewingPdf.locator("#readerEvidenceMarks span");
    await marks.first().waitFor();
    assert.equal(await reviewingPdf.locator("#readerEvidenceQuote").textContent(), printedQuote);
    assert.equal(await marks.evaluateAll(rects => new Set(rects.map(rect => rect.style.top)).size), 2);
    await reviewer.clock.pauseAt(await reviewer.evaluate(() => Date.now() + 300));
    const save = workspace(researcher).getByRole("button", {name: "Save as page note"}).first();
    const [live] = await Promise.all([reviewer.waitForResponse(reviewing), save.click()]);
    const [note] = (await live.json()).annotations;
    assert.equal(note.comment, comparison);
    assert.equal(note.attachment, records[0].sha256);
    await reviewer.clock.resume();
    await reviewingPdf.locator("#annotationList").getByText("Research note", {exact: true}).waitFor();
    await reviewingPdf.locator("#annotationList").getByText(note.researchEvidence.quote, {exact: true}).waitFor();
    const reopenNote = workspace(reviewer).getByRole("button", {name: "Open saved page note", exact: true});
    assert.equal(await marks.evaluateAll(rects => new Set(rects.map(rect => rect.style.top)).size), 2);
    await reviewingPdf.getByRole("button", {name: "Close reader"}).click();
    await reopenNote.waitFor();
    const scanLinks = workspace(reviewer).getByRole("button", {name: "Read Archive scan, page 2", exact: true});
    await scanLinks.first().click();
    const scan = reviewer.getByRole("dialog", {name: "mixed-scan.pdf", exact: true});
    const scanMark = scan.locator("#readerEvidenceMarks span");
    await scan.getByText("OCR location. Compare the highlight with the scan.").waitFor();
    assert.equal(await scan.locator("#readerEvidenceQuote").textContent(), scanQuote);
    assert.equal(await scanMark.count(), 1);
    const relativeLeft = await scanMark.evaluate(mark => Number.parseFloat(mark.style.left) / mark.offsetParent.clientWidth);
    assert.ok(relativeLeft > 0.43 && relativeLeft < 0.45);
    await workspace(researcher).getByRole("button", {name: "Save as page note", exact: true}).first().click();
    await scan.getByRole("button", {name: "Show cited passage", exact: true}).waitFor();
    await scan.getByRole("button", {name: "Close reader"}).click();
    await scanLinks.nth(1).click();
    await scan.getByText("OCR evidence. Compare the quote with the scan.").waitFor();
    assert.equal(await scan.locator("#readerEvidenceQuote").textContent(), partialScanQuote);
    assert.equal(await scanMark.count(), 0);
    await scan.getByRole("button", {name: "Show cited passage", exact: true}).click();
    await scan.getByText("OCR location. Compare the highlight with the scan.").waitFor();
    assert.equal(await scan.locator("#readerEvidenceQuote").textContent(), scanQuote);
    assert.equal(await scanMark.count(), 1);
    await scan.getByRole("button", {name: "Previous page"}).click();
    await scan.locator("#readerEvidence").waitFor({state: "hidden"});
    await scan.getByRole("button", {name: "Close reader"}).click();
    outage = true;
    await workspace(reviewer).getByRole("button", {name: "Refresh", exact: true}).click();
    await reconnecting.getByText("Waiting for the library to reconnect…", {exact: true}).waitFor();
    await workspace(reviewer).getByRole("button", {name: "Close", exact: true}).click();
    const readsBeforeClose = interruptedReads;
    await reviewer.clock.runFor(2500);
    assert.equal(interruptedReads, readsBeforeClose);
    outage = false;
    await reviewer.getByRole("button", {name: "Reference guide", exact: true}).click();
    await reviewer.getByRole("button", {name: "Read test.pdf", exact: true}).click();
    await reviewingPdf.getByRole("button", {name: "Show cited passage", exact: true}).click();
    await marks.first().waitFor();
    await reviewingPdf.getByLabel("Zoom", {exact: true}).selectOption("1.5");
    await marks.first().waitFor();
    assert.equal(await reviewingPdf.locator("#readerEvidenceQuote").textContent(), printedQuote);

    const history = await db.jobs.list();
    assert.deepEqual(history.jobs.map(job => job.input.mode), ["analyse"]);
    assert.deepEqual(history.jobs[0].input.sources.map(source => source.itemId), records.map(record => record.id));
    assert.deepEqual(history.jobs[0].input.sources.map(source => source.sha256), records.map(record => record.sha256));
    await workspace(researcher).getByRole("button", {name: "Run research"}).click();
    await workspace(researcher).getByText(/daily inference request limit has been reached/).waitFor();
    assert.equal(requests, 1);
    await open(reviewer, reader.token);
    await reviewer.getByRole("button", {name: "Research workspace", exact: true}).click();
    await opened.click();
    await workspace(reviewer).getByText(comparison, {exact: false}).waitFor();
    const [guide, archive] = records;
    await db.patch(guide.id, randomUUID(), 1, {attachments: []});
    await workspace(researcher).getByRole("button", {name: /^Read Reference guide, page /}).click();
    const pdf = researcher.getByRole("dialog", {name: "Reference guide"});
    await pdf.locator("#readerSheet").waitFor({state: "visible"});
    await pdf.locator("#readerEvidenceMarks span").first().waitFor();
    assert.equal(await pdf.getByRole("button", {name: "Add page note"}).count(), 0);
    await pdf.getByRole("button", {name: "Close reader"}).click();

    async function saveFromHistory(evidenceIndex) {
      return fetch(`${origin}/v1/libraries/${scope}/jobs/${history.jobs[0].id}/annotations`, {
        method: "POST", headers: {authorization: "Bearer " + owner, "content-type": "application/json", "idempotency-key": randomUUID()},
        body: JSON.stringify({findingIndex: 0, evidenceIndex})
      });
    }
    const retainedGuide = randomUUID();
    await db.put(retainedGuide, randomUUID(), 0, {type: "document", title: "Current guide",
      attachments: [{sha256: guide.sha256, name: "Retained guide.pdf", contentType: "application/pdf"}]});
    await db.markDuplicate(guide.id, randomUUID(), {baseRevision: 2, target: retainedGuide, targetRevision: 1});
    await workspace(researcher).getByRole("button", {name: /^Read Reference guide, page /}).click();
    const retainedReader = researcher.getByRole("dialog", {name: "Retained guide.pdf", exact: true});
    await retainedReader.locator("#readerEvidenceMarks span").first().waitFor();
    assert.equal(await retainedReader.locator("#readerEvidenceQuote").textContent(), printedQuote);
    await retainedReader.getByRole("button", {name: "Copy PDF page link", exact: true}).waitFor();
    await retainedReader.getByRole("button", {name: "Close reader", exact: true}).click();
    await workspace(reviewer).getByRole("button", {name: "Close", exact: true}).click();
    await open(reviewer, reader.token);
    await reviewer.getByRole("button", {name: "Research workspace", exact: true}).click();
    await opened.click();
    await reopenNote.first().click();
    const retainedReview = reviewer.getByRole("dialog", {name: "Retained guide.pdf", exact: true});
    const currentNote = retainedReview.locator('#annotationList li[aria-current="true"]');
    await currentNote.getByText(comparison).waitFor();
    assert.equal(await retainedReview.locator("#readerEvidenceQuote").textContent(), printedQuote);
    await retainedReview.getByRole("button", {name: "Close reader", exact: true}).click();
    const keptNote = await saveFromHistory(0);
    assert.equal(keptNote.status, 200);
    const kept = await keptNote.json();
    assert.deepEqual({id: kept.id, item: kept.item, created: kept.created}, {id: note.id, item: guide.id, created: false});

    const [archiveHolder, anotherCopy] = Array.from({length: 2}, randomUUID);
    await db.patch(archive.id, randomUUID(), 1, {attachments: []});
    const scanFile = {sha256: archive.sha256, name: "Moved scan.pdf", contentType: "application/pdf"};
    await db.put(archiveHolder, randomUUID(), 0, {type: "document", title: "Current archive scan", attachments: [scanFile]});
    await db.put(anotherCopy, randomUUID(), 0, {type: "document", title: "Another copy of the scan", attachments: [scanFile]});
    const ambiguous = await saveFromHistory(2);
    assert.equal(ambiguous.status, 409);
    assert.match((await ambiguous.json()).error, /multiple active references/);
    await db.setTrash(anotherCopy, randomUUID(), {baseRevision: 1, trashed: true});
    await workspace(researcher).getByRole("button", {name: "Read Archive scan, page 2", exact: true}).last().click();
    const movedReader = researcher.getByRole("dialog", {name: "Moved scan.pdf", exact: true});
    await movedReader.getByText("OCR evidence. Compare the quote with the scan.").waitFor();
    assert.equal(await movedReader.locator("#readerEvidenceQuote").textContent(), partialScanQuote);
    await movedReader.getByRole("button", {name: "Copy PDF page link", exact: true}).waitFor();
    await movedReader.getByRole("button", {name: "Close reader", exact: true}).click();
    const savedResponse = await saveFromHistory(2);
    assert.equal(savedResponse.status, 200);
    const saved = await savedResponse.json();
    assert.deepEqual({item: saved.item, attachment: saved.attachment, page: saved.page, created: saved.created},
      {item: archiveHolder, attachment: archive.sha256, page: 2, created: true});
    const {annotations: [moved]} = await db.annotations.list(archiveHolder, {attachment: archive.sha256, page: 2});
    assert.equal(moved.researchEvidence.sourceItem, archive.id);
    assert.equal(moved.researchEvidence.quote, partialScanQuote);
    await reopenNote.nth(2).waitFor();
    const jobUrl = `${origin}/v1/libraries/${scope}/jobs/${history.jobs[0].id}`;
    const readJob = async () => {
      const response = await fetch(jobUrl, {headers: {authorization: "Bearer " + reader.token}});
      assert.equal(response.status, 200);
      return response.json();
    };
    const {savedEvidence} = await readJob();
    assert.deepEqual(savedEvidence[2], {findingIndex: 0, evidenceIndex: 2, id: moved.id, item: archiveHolder,
      attachment: archive.sha256, page: 2, revision: 1});
    await db.patch(archive.id, randomUUID(), 2, {attachments: [scanFile]});
    const repeated = await saveFromHistory(2);
    assert.equal(repeated.status, 200);
    const {id: savedAgain, created} = await repeated.json();
    assert.deepEqual({savedAgain, created}, {savedAgain: saved.id, created: false});
    const removed = await fetch(`${origin}/v1/libraries/${scope}/items/${archiveHolder}/annotations/${moved.id}`, {
      method: "DELETE", headers: {authorization: "Bearer " + owner, "content-type": "application/json", "idempotency-key": randomUUID()},
      body: JSON.stringify({baseRevision: moved.revision})
    });
    assert.equal(removed.status, 200);
    const deletedNote = workspace(reviewer).getByRole("button", {name: "Page note was deleted", exact: true});
    await deletedNote.waitFor();
    assert.ok(await deletedNote.isDisabled());
    assert.deepEqual((await readJob()).savedEvidence[2], {...savedEvidence[2], revision: 2, deleted: true});
  } finally {
    publication.resolve();
    await browser.close();
  }
});

test("research workspace analyses indexed PDFs and shows pinned source links to readers", {timeout: 60000}, async t => {
  const [scope, owner, id] = Array.from({length: 3}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-indexed-workspace-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await db.members.issue({name: "Research reader", role: "reader"});
  const question = "What does the text say about Alice?";
  const claim = "The selected edition mentions Alice.";
  const title = "Wonderland study";
  let inferenceRequests = 0;
  const model = createServer(async (req, res) => {
    const prompt = JSON.parse(Buffer.concat(await req.toArray()));
    if (++inferenceRequests === 1) {
      res.writeHead(503, {"retry-after": "4"}).end();
      return;
    }
    const {passages} = JSON.parse(prompt.messages.at(-1).content);
    const passage = passages.find(entry => /Alice/i.test(entry.text));
    const evidence = passage ? [{passage: passage.id, quote: passage.text.slice(0, 65)}] : [];
    const content = JSON.stringify({findings: [{claim, evidence}]});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "indexed-workspace"}));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const provider = {url: new URL("http://127.0.0.1:" + model.address().port), model: "indexed-workspace"};
  const server = api(db, scope, owner, files, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.shutdown();
    await db.close();
    await new Promise(resolve => model.close(resolve));
    await rm(files, {recursive: true, force: true});
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const uploaded = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha256, {
    method: "PUT", headers: {authorization: "Bearer " + owner, "content-type": "application/octet-stream"}, body: pdf
  });
  assert.equal(uploaded.status, 200);
  await db.put(id, randomUUID(), 0, {type: "book", title, attachments: [{name: "wonderland.pdf", sha256, contentType: "application/pdf"}]});
  const deadline = Date.now() + 13000;
  let indexed;
  do {
    indexed = (await db.searchPdfs("Alice")).hits.find(hit => hit.itemId === id);
    if (!indexed) await delay(100);
  } while (!indexed && Date.now() < deadline);
  assert.ok(indexed, "Background extraction must index the source before library analysis");

  async function workspace(token) {
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: "Research workspace", exact: true}).click();
    return {page, dialog: page.getByRole("dialog", {name: "Research workspace"})};
  }
  const {dialog: researcher} = await workspace(owner);
  const run = researcher.getByRole("button", {name: "Run research"});
  assert.ok(await run.isDisabled());
  await researcher.getByLabel("Sources", {exact: true}).selectOption("indexed");
  await researcher.getByLabel("PDF search terms").fill("Alice");
  assert.ok(await run.isDisabled());
  await researcher.getByLabel("Research question").fill(question);
  await run.click();
  await researcher.locator("#researchJobState").getByText("Waiting to retry the model…", {exact: true}).waitFor();
  await researcher.getByText(claim, {exact: false}).waitFor();
  const {page: readerPage, dialog: reviewer} = await workspace(reader.token);
  await reviewer.getByRole("button", {name: question, exact: true}).click();
  await reviewer.getByText(claim, {exact: false}).waitFor();
  assert.equal(await reviewer.getByRole("button", {name: "Run research"}).count(), 0);
  await reviewer.getByRole("button", {name: /^Wonderland study · Match on page /}).click();
  const pdfReader = readerPage.getByRole("dialog", {name: "wonderland.pdf", exact: true});
  await pdfReader.locator("#readerSheet").waitFor({state: "visible"});
  const finished = (await db.jobs.list()).jobs.find(job => job.input.question === question);
  assert.equal(finished.attempts, 2);
  assert.equal(inferenceRequests, 2);
  assert.equal(finished.input.sources[0].sha256, sha256);
  const pageNumber = pdfReader.getByRole("spinbutton", {name: "Page"});
  assert.equal(await pageNumber.inputValue(), String(finished.input.sources[0].matchedPage));

  await pageNumber.fill("1");
  await pageNumber.press("Enter");
  await pdfReader.locator("#readerText").getByText("Title:", {exact: true}).waitFor();
  const text = (await pdfReader.locator("#readerText span").allTextContents()).join(" ").replace(/\s+/gu, " ").trim();
  const quote = "Alice";
  const first = text.indexOf(quote), second = text.indexOf(quote, first + quote.length);
  assert.ok(first > 0 && second > first);
  const source = {itemId: id, sha256};
  const fixture = {id: randomUUID(), state: "succeeded", input: {sources: [source]}, result: {
    findings: [["Second occurrence", second], ["Unaligned occurrence", 0]].map(([claim, start]) => ({claim,
      evidence: [{...source, page: 1, quote, start, end: start + quote.length, method: "pdf-text"}]}))
  }};
  for (const findingIndex of [0, 1]) {
    await db.annotations.saveResearchEvidence(fixture, randomUUID(), {findingIndex, evidenceIndex: 0}, undefined, async () => {});
  }
  const locate = claim => pdfReader.locator("#annotationList li").filter({hasText: claim}).getByRole("button", {name: "Show cited passage"});
  await locate("Second occurrence").click();
  const mark = pdfReader.locator("#readerEvidenceMarks span").first();
  await mark.waitFor();
  const occurrence = pdfReader.locator("#readerText span").filter({hasText: /^Alice$/}).nth(1);
  const expected = await occurrence.evaluate(span => {
    const range = document.createRange();
    range.selectNodeContents(span);
    return range.getBoundingClientRect().top;
  });
  assert.ok(Math.abs((await mark.boundingBox()).y - expected) < 1);
  await locate("Unaligned occurrence").click();
  await pdfReader.getByText("The quote could not be located in the PDF text layer.").waitFor();
  assert.equal(await pdfReader.locator("#readerEvidenceQuote").textContent(), quote);
  assert.equal(await pdfReader.locator("#readerEvidenceMarks span").count(), 0);
});

test("bibliography files transfer multiple pages and update a collaborator's library", {timeout: 60000}, async t => {
  const from = randomUUID(), to = randomUUID(), token = randomUUID();
  const source = await openLibrary(process.env.DATABASE_URL, from);
  t.after(() => source.close());
  const target = await openLibrary(process.env.DATABASE_URL, to);
  t.after(() => target.close());
  const libraries = new Map([[from, source], [to, target]].map(([id, library]) =>
    [id, libraryContext(library, id, tokenDigest(token), "/unused")]));
  const server = apiServer(id => libraries.get(id), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  const origin = "http://127.0.0.1:" + server.address().port;
  const {token: reader} = await target.members.issue({name: "Bibliography reader", role: "reader"});
  const references = Array.from({length: 101}, (_, i) => ({id: randomUUID(), type: "book",
    title: "Survey volume " + (i + 1), author: [{literal: "Field Society"}], issued: {"date-parts": [[2000 + i]]}}));
  await source.importBibliography(references.slice(0, 100), randomUUID());
  await source.importBibliography(references.slice(100), randomUUID());
  const browser = await chromium.launch();
  try {
    async function open(id, credential) {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.getByLabel("Library ID").fill(id);
      await page.getByLabel("Access token").fill(credential);
      await page.getByRole("button", {name: "Open library"}).click();
      await page.getByRole("heading", {name: "Library", exact: true}).waitFor();
      return page;
    }
    const original = await open(from, token);
    await original.getByRole("button", {name: "Bibliography", exact: true}).click();
    const [download] = await Promise.all([
      original.waitForEvent("download"),
      original.getByRole("button", {name: "Export library as CSL JSON"}).click()
    ]);
    assert.equal(download.suggestedFilename(), "metis-bibliography.json");
    const contents = await readFile(await download.path());
    assert.deepEqual(JSON.parse(contents).map(item => item.id).sort(), references.map(item => item.id).sort());
    await original.getByText("101 references exported.", {exact: true}).waitFor();
    const importer = await open(to, token), observer = await open(to, reader);
    await observer.getByRole("button", {name: "Bibliography", exact: true}).click();
    assert.equal(await observer.getByRole("button", {name: "Import bibliography"}).count(), 0);
    await observer.getByRole("button", {name: "Close", exact: true}).click();
    await observer.getByLabel("Search titles").fill("Survey volume 101");
    await importer.getByRole("button", {name: "Bibliography", exact: true}).click();
    const file = importer.getByLabel("Bibliography file");
    const submit = importer.getByRole("button", {name: "Import bibliography"});
    await file.setInputFiles({name: "invalid.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify([...references, {type: "book"}]))});
    await submit.click();
    await importer.getByText("Reference 102 is invalid. Expected a nonempty title", {exact: true}).waitFor();
    assert.equal(await target.changeCursor(), "0");
    const payload = {name: download.suggestedFilename(), mimeType: "application/json", buffer: contents};
    await file.setInputFiles(payload);
    await submit.click();
    await importer.getByText("Imported 101 · Already present 0 · In Trash 0", {exact: true}).waitFor();
    await observer.getByRole("button", {name: "Survey volume 101", exact: true}).waitFor();
    await file.setInputFiles(payload);
    await submit.click();
    await importer.getByText("Imported 0 · Already present 101 · In Trash 0", {exact: true}).waitFor();
    await original.getByLabel("Export format").selectOption("bibtex");
    const [bibtex] = await Promise.all([
      original.waitForEvent("download"),
      original.getByRole("button", {name: "Export library as BibTeX"}).click()
    ]);
    assert.equal(bibtex.suggestedFilename(), "metis-bibliography.bib");
    assert.ok((await readFile(await bibtex.path(), "utf8")).includes("metisid = {" + references[100].id + "}"));
    await file.setInputFiles({name: "field.ris", mimeType: "text/plain", buffer: Buffer.from(
      "TY  - BOOK\nTI  - RIS field work\nAB  - Public abstract\nN1  - Private notes\nER  - \nTY  - BOOK\n")});
    await submit.click();
    await importer.getByText("Imported 1 · Already present 0 · In Trash 0 · Skipped 1", {exact: true}).waitFor();
    await importer.getByText(/Conversion issues/).click();
    await importer.getByText("Reference 1 · Omitted fields · N1", {exact: true}).waitFor();
  } finally {
    await browser.close();
  }
});

test("large result sets keep a bounded grid, keyboard position and accessible names", {timeout: 40000}, async t => {
  const [scope, owner] = Array.from({length: 2}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const longTitle = "Reference 2 " + "long title with detailed words ".repeat(15).trim();
  const items = Array.from({length: 301}, (_, index) => ({id: "00000000-0000-4000-8000-" + String(index).padStart(12, "0"),
    type: "book", title: index === 1 ? longTitle : "Reference " + (index + 1)}));
  for (let offset = 0; offset < items.length; offset += 100) {
    await library.importBibliography(items.slice(offset, offset + 100), randomUUID());
  }
  const server = api(library, scope, owner, "/unused", null, null);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await library.close(); });
  const page = await browser.newPage({viewport: {width: 1200, height: 800}});
  const events = page.waitForEvent("websocket", socket => socket.url().endsWith("/events"));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(owner);
  await page.getByRole("button", {name: "Open library"}).click();
  const search = page.getByLabel("Search titles"), grid = page.getByRole("grid", {name: "Search results"});
  const rows = grid.getByRole("row"), more = page.getByRole("button", {name: "Load more", exact: true});
  const focused = () => grid.locator("button:focus").textContent();
  await grid.getByRole("button", {name: "Reference 1", exact: true}).waitFor();
  assert.equal(await grid.getAttribute("aria-rowcount"), "-1");
  await search.press("Tab");
  assert.equal(await focused(), "Reference 1");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), longTitle);
  assert.equal(await grid.getByRole("button", {name: longTitle, exact: true}).count(), 1);
  await grid.locator("button:focus").evaluate(button => { button.dataset.initial = "true"; });

  await library.patch(items[1].id, randomUUID(), 1, {title: "Reference 2 updated live"});
  await grid.getByRole("button", {name: "Reference 2 updated live", exact: true}).waitFor();
  assert.equal(await focused(), "Reference 2 updated live");
  assert.equal(await grid.locator("button:focus").getAttribute("data-initial"), "true");
  await page.keyboard.press("PageDown");
  assert.ok(Number(await grid.locator('li:has(button:focus)').getAttribute("aria-rowindex")) > 2);
  await page.keyboard.press("End");
  assert.equal(await focused(), "Reference 50");
  await page.keyboard.press("Tab");
  assert.equal(await more.evaluate(button => button === document.activeElement), true);
  const pageInFlight = Promise.withResolvers(), releasePage = Promise.withResolvers();
  t.after(releasePage.resolve);
  await page.route("**/items?*after=" + items[49].id, async route => {
    const response = await route.fetch();
    pageInFlight.resolve();
    await releasePage.promise;
    await route.fulfill({response});
  }, {times: 1});
  await more.press("Enter");
  await pageInFlight.promise;
  try {
    const delivered = (await events).waitForEvent("framereceived", ({payload}) => {
      const frame = JSON.parse(payload);
      return frame.type === "changes" && frame.changes.some(change => change.id === items[50].id);
    });
    await library.patch(items[50].id, randomUUID(), 1, {title: "Reference 51 edited during pagination"});
    await delivered;
  } finally { releasePage.resolve(); }
  await grid.locator("button:focus").filter({hasText: "Reference 51 edited during pagination"}).waitFor({timeout: 5000});
  for (let first = 101; first <= 301; first += 50) {
    await more.press("Enter");
    await grid.locator("button:focus").filter({hasText: new RegExp("^Reference " + first + "$")}).waitFor();
    assert.ok(await rows.count() <= 20);
  }
  assert.equal(await grid.getAttribute("aria-rowcount"), "301");
  assert.equal(await grid.locator('li:has(button:focus)').getAttribute("aria-rowindex"), "301");
  const refreshed = [];
  function captureListRequest(request) {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/items")) refreshed.push(url.searchParams.get("after"));
  }
  page.on("request", captureListRequest);
  await library.patch(items[300].id, randomUUID(), 1, {title: "Reference 301 edited live"});
  await grid.getByRole("button", {name: "Reference 301 edited live", exact: true}).waitFor({timeout: 5000});
  page.off("request", captureListRequest);
  assert.deepEqual(refreshed, [items[299].id]);
  assert.equal(await focused(), "Reference 301 edited live");
  await library.setTrash(items[1].id, randomUUID(), {baseRevision: 2, trashed: true});
  await page.waitForFunction(() => document.getElementById("items").getAttribute("aria-rowcount") === "300");
  assert.equal(await grid.locator('li:has(button:focus)').getAttribute("aria-rowindex"), "300");
  assert.equal(await focused(), "Reference 301 edited live");
  await library.put("00000000-0000-4000-8000-000000000450", randomUUID(), 0, {type: "book", title: "Added after pagination"});
  await page.waitForFunction(() => document.getElementById("items").getAttribute("aria-rowcount") === "301");
  assert.equal(await focused(), "Reference 301 edited live");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", {name: "Reference 301 edited live", exact: true}).waitFor();
  await page.getByRole("button", {name: "Back to results", exact: true}).click();
  assert.equal(await focused(), "Reference 301 edited live");
  await page.keyboard.press("Control+Home");
  assert.equal(await focused(), "Reference 1");

  await page.setViewportSize({width: 320, height: 690});
  await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
  const reset = page.waitForResponse(response => new URL(response.url()).searchParams.get("q") === "Reference");
  await search.fill("Reference");
  await reset;
  await more.waitFor();
  const pending = Promise.withResolvers(), gate = Promise.withResolvers(), finished = Promise.withResolvers();
  t.after(gate.resolve);
  await page.route("**/items?*after=*", async route => {
    const response = await route.fetch();
    pending.resolve();
    await gate.promise;
    try { await route.fulfill({response}); }
    catch { /* The search can abort the previous request before it responds. */ }
    finally { finished.resolve(); }
  });
  await more.press("Enter");
  await pending.promise;
  await search.fill("Reference 300");
  await grid.getByRole("button", {name: "Reference 300", exact: true}).waitFor();
  gate.resolve();
  await finished.promise;
  assert.equal(await grid.getAttribute("aria-rowcount"), "1");
  await search.press("Tab");
  assert.equal(await focused(), "Reference 300");
  const previousGrid = await grid.elementHandle();
  const currentButton = await grid.getByRole("button", {name: "Reference 300", exact: true}).elementHandle();
  await library.put("00000000-0000-4000-8000-000000000500", randomUUID(), 0, {type: "book", title: "Reference 300 supplement"});
  await grid.getByRole("button", {name: "Reference 300 supplement", exact: true}).waitFor();
  assert.equal(await grid.getAttribute("aria-rowcount"), "2");
  assert.equal(await previousGrid.evaluate(node => node.isConnected), false);
  assert.equal(await currentButton.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "Reference 300 supplement");
  const reflow = await page.evaluate(() => ({page: document.documentElement.scrollWidth, viewport: window.innerWidth,
    result: document.getElementById("items").scrollWidth}));
  assert.ok(reflow.page <= reflow.viewport && reflow.result <= reflow.viewport, JSON.stringify(reflow));
});

test("expanded PDF search stays live across pages of the same reference", {timeout: 30000}, async t => {
  const [scope, owner] = Array.from({length: 2}, randomUUID);
  const earlier = "00000000-0000-4000-8000-000000000001", original = "00000000-0000-4000-8000-000000000002";
  const root = await mkdtemp(join(tmpdir(), "metis-live-pdf-search-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(library, scope, owner, root, null, null);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await library.close(); await rm(root, {recursive: true, force: true}); });
  const origin = "http://127.0.0.1:" + server.address().port;
  async function upload(id, count) {
    const description = "Hydrology research documents the condition of the estuary and surrounding land.";
    const pdf = textPdf(Array.from({length: count}, () => description));
    const digest = createHash("sha256").update(pdf).digest("hex");
    const response = await fetch(`${origin}/v1/libraries/${scope}/items/${id}/pdf/${digest}`, {method: "PUT", body: pdf,
      headers: {authorization: "Bearer " + owner, "content-type": "application/pdf", "idempotency-key": randomUUID()}});
    assert.equal(response.status, 201);
    await response.body.cancel();
  }
  await library.put(original, randomUUID(), 0, {title: "Estuary survey", type: "report"});
  await upload(original, 51);

  const page = await browser.newPage();
  await page.goto(origin);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(owner);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByLabel("Search in").selectOption("pdf");
  await page.getByLabel("Search PDF text").fill("hydrology");
  const grid = page.getByRole("grid", {name: "Search results"});
  const more = page.getByRole("button", {name: "Load more", exact: true});
  const activeResult = grid.locator("button:focus");
  await more.waitFor();
  await more.press("Enter");
  await activeResult.filter({hasText: "Estuary survey · page 51"}).waitFor();
  assert.equal(await grid.getAttribute("aria-rowcount"), "51");

  await library.patch(original, randomUUID(), 2, {title: "Estuary survey revised"});
  await activeResult.filter({hasText: "Estuary survey revised · page 51"}).waitFor();
  await page.keyboard.press("Home");
  assert.equal(await activeResult.textContent(), "Estuary survey revised · page 1");
  await library.put(earlier, randomUUID(), 0, {title: "Earlier field notes", type: "report"});
  await upload(earlier, 1);
  await page.waitForFunction(() => document.getElementById("items").getAttribute("aria-rowcount") === "52");
  assert.equal(await grid.getByRole("button", {name: "Earlier field notes · page 1", exact: true}).isVisible(), true);
  assert.equal(await activeResult.textContent(), "Estuary survey revised · page 1");
  await page.keyboard.press("Home");
  assert.equal(await activeResult.textContent(), "Earlier field notes · page 1");
  await page.keyboard.press("End");
  assert.equal(await activeResult.textContent(), "Estuary survey revised · page 51");
});

test("researcher can create, search, edit and cite through the web client", {timeout: 60000}, async t => {
  const scope = randomUUID(), token = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const question = "Where can I find papers about coastal field work?";
  const queries = [];
  const inference = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    assert.deepEqual(JSON.parse(input.messages[1].content), {question});
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({queries: ["coastal field studies"]})}}]}));
  });
  inference.listen(0, "127.0.0.1");
  await once(inference, "listening");
  const provider = {url: new URL("http://127.0.0.1:" + inference.address().port), model: "browser-fixture"};
  const server = api(db, scope, token, undefined, provider, async params => {
    queries.push(params.toString());
    const exact = params.has("doi");
    return {source: exact ? "datacite" : "crossref", results: [{
      data: {title: "Discovered publication", type: "article-journal", DOI: "10.5555/browser.fixture",
        URL: "https://doi.org/10.5555/browser.fixture"},
      evidence: exact ? {provider: "DataCite", url: "https://api.datacite.org/dois/10.5555%2Fbrowser.fixture"} :
        {provider: "Crossref", url: "https://api.crossref.org/works/10.5555%2Fbrowser.fixture"}
    }]};
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await db.close();
    await new Promise(resolve => inference.close(resolve));
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    const faults = [];
    page.on("pageerror", err => faults.push(err.message));
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: "Add reference"}).click();
    await page.getByLabel("Title", {exact: true}).fill("Coastal Ecology");
    await page.getByLabel("CSL item type").fill("book");
    await page.getByText("Bibliographic details", {exact: true}).click();
    await page.getByLabel("Publisher", {exact: true}).fill("Coastal Editions");
    await page.getByRole("button", {name: "Save reference"}).click();
    await page.getByRole("button", {name: "Coastal Ecology", exact: true}).waitFor();
    await page.getByLabel("Search titles").fill("no matching source");
    await page.getByText("No matching references.").waitFor();
    await page.getByLabel("Search titles").fill("Ecology");
    await page.getByRole("button", {name: "Coastal Ecology", exact: true}).click();
    await page.getByLabel("Title", {exact: true}).fill("Coastal Ecology Revised");
    await page.getByRole("button", {name: "Save reference"}).click();
    await page.getByRole("button", {name: "Coastal Ecology Revised", exact: true}).waitFor();
    await page.getByRole("button", {name: "Generate APA citation"}).click();
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("Coastal Ecology Revised"));
    await page.getByText("Portable citation marker", {exact: true}).click();
    const originalMarker = await page.getByLabel("Marker", {exact: true}).inputValue();
    assert.match(originalMarker, /^\[\[METIS-CITES\/1\//);
    assert.equal(decodeTransfer(originalMarker).items[0].publisher, "Coastal Editions");
    await page.getByRole("button", {name: "Team access"}).click();
    await page.getByText("Agent connection", {exact: true}).click();
    assert.equal(await page.getByLabel("API origin", {exact: true}).inputValue(), new URL(page.url()).origin);
    assert.equal(await page.getByLabel("Library UUID", {exact: true}).inputValue(), scope);
    await page.getByLabel("Credential label").fill("Field reviewer");
    await page.getByLabel("Role", {exact: true}).selectOption("editor");
    await page.getByRole("button", {name: "Create credential"}).click();
    const issued = page.getByLabel("Copy this token now");
    await issued.waitFor();
    const peerToken = await issued.inputValue();
    assert.match(peerToken, /^[0-9a-f]{64}$/);
    await page.getByRole("button", {name: "Close", exact: true}).click();
    const [{id: noteId}] = (await db.list(null, "Coastal Ecology Revised")).items;
    const peer = await browser.newPage();
    await peer.goto(page.url());
    await peer.getByLabel("Library ID").fill(scope);
    await peer.getByLabel("Access token").fill(peerToken);
    await peer.getByRole("button", {name: "Open library"}).click();
    const noteSocket = peer.waitForEvent("websocket", socket => socket.url().endsWith("/notes/" + noteId));
    await peer.getByRole("button", {name: "Coastal Ecology Revised"}).click();
    const stream = await noteSocket;
    await peer.getByText("Connected", {exact: true}).waitFor();
    await page.getByLabel("Shared note", {exact: true}).fill("Check the field measurements.");
    await peer.waitForFunction(() => document.querySelector("#note").value === "Check the field measurements.");
    const fieldNotes = "Checked both field measurements.\n" + "Reviewed the field log.\n".repeat(1200);
    await peer.getByLabel("Shared note", {exact: true}).fill(fieldNotes);
    await page.waitForFunction(expected => document.querySelector("#note").value === expected, fieldNotes);
    const agentNote = "\nAn agent checked the figures.";
    const delta = stream.waitForEvent("framereceived", frame => JSON.parse(frame.payload).type === "delta");
    const appended = await fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/notes/" + noteId + "/append", {
      method: "POST", headers: {authorization: "Bearer " + peerToken, "content-type": "application/json", "idempotency-key": randomUUID()},
      body: JSON.stringify({text: agentNote})
    });
    assert.equal(appended.status, 200);
    assert.ok((await delta).payload.length < 500);
    await page.waitForFunction(() => document.querySelector("#note").value.endsWith("An agent checked the figures."));
    await peer.waitForFunction(() => document.querySelector("#note").value.endsWith("An agent checked the figures."));
    const titleField = {exact: true};
    await page.getByLabel("Title", titleField).fill("Owner's coastal records");
    await peer.getByLabel("Title", titleField).fill("Reviewer's coastal records");
    await page.getByRole("button", {name: "Save reference"}).click();
    await page.getByText("Reference saved.", {exact: true}).waitFor();
    await peer.getByRole("button", {name: "Save reference"}).click();
    await peer.getByText("These fields changed while you were editing.").waitFor();
    const conflict = await peer.locator("#conflictFields").innerText();
    assert.match(conflict, /Owner's coastal records/);
    assert.match(conflict, /Reviewer's coastal records/);
    await peer.getByRole("button", {name: "Use my values"}).click();
    await peer.getByText("Reference saved.", {exact: true}).waitFor();
    assert.equal(await peer.getByLabel("Title", titleField).inputValue(), "Reviewer's coastal records");
    await peer.waitForFunction(() => !document.querySelector("#note").disabled);
    await peer.getByRole("button", {name: "Relink citations", exact: true}).click();
    const transfer = peer.getByRole("dialog", {name: "Relink citations"});
    const markerField = transfer.getByLabel("Citation markers, one per line");
    await markerField.fill(originalMarker);
    await transfer.getByRole("button", {name: "Relink markers"}).click();
    await transfer.getByText("Linked 1 · Embedded 0 · Ambiguous 0", {exact: true}).waitFor();
    const linkedMarker = await markerField.inputValue();
    assert.equal(decodeTransfer(linkedMarker).items[0].title, "Reviewer's coastal records");
    await peer.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await transfer.getByRole("button", {name: "Copy updated markers"}).click();
    await transfer.getByText("Citation markers copied.", {exact: true}).waitFor();
    assert.equal(await peer.evaluate(() => navigator.clipboard.readText()), linkedMarker);
    await transfer.getByText("Bibliography", {exact: true}).click();
    await transfer.getByText(/Reviewer.s coastal records/).waitFor();
    await transfer.getByRole("button", {name: "Close", exact: true}).click();

    await page.getByRole("button", {name: "Team access"}).click();
    assert.ok(await issued.isHidden());
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", {name: "Revoke Field reviewer"}).click();
    await page.getByText("Field reviewer · editor · Revoked").waitFor();
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await peer.getByText("Sync rejected. Local edits are retained.").waitFor();
    assert.equal(await peer.getByLabel("Shared note", {exact: true}).inputValue(), fieldNotes + agentNote);
    await peer.close();
    await page.getByRole("button", {name: "Manage collections", exact: true}).click();
    await page.getByLabel("Name", {exact: true}).fill("Research");
    await page.getByRole("button", {name: "Save collection"}).click();
    await page.getByText("Collection saved.", {exact: true}).waitFor();
    await page.getByLabel("Collection to edit").selectOption("");
    await page.getByLabel("Name", {exact: true}).fill("Coastal sources");
    await page.getByLabel("Parent collection").selectOption({label: "Research"});
    await page.getByRole("button", {name: "Save collection"}).click();
    await page.getByText("Collection saved.", {exact: true}).waitFor();
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await page.getByLabel("Search titles").fill("Reviewer's coastal records");
    await page.getByRole("button", {name: "Reviewer's coastal records", exact: true}).click();
    await page.getByLabel("Tags, one per line").fill("Marine ecology\nField work");
    await page.getByRole("button", {name: "Save reference"}).click();
    await page.getByText("Reference saved.", {exact: true}).waitFor();
    const fullName = "Research › Coastal sources";
    await page.getByLabel("Add to collection", {exact: true}).selectOption({label: fullName});
    await page.getByRole("button", {name: "Add reference to collection"}).click();
    await page.getByRole("button", {name: "Remove from " + fullName}).waitFor();
    await page.getByLabel("Collection", {exact: true}).selectOption({label: fullName});
    await page.getByLabel("Filter by tag").fill("Other field work");
    await page.getByText("No matching references.").waitFor();
    await page.getByLabel("Filter by tag").fill("FIELD WORK");
    await page.getByRole("button", {name: "Reviewer's coastal records", exact: true}).waitFor();
    await page.getByLabel("Collection", {exact: true}).selectOption("");
    await page.getByLabel("Filter by tag").fill("");
    await page.getByRole("button", {name: "Discover sources", exact: true}).click();
    await page.getByLabel("DOI or bibliographic query").fill("10.5555/browser.fixture");
    await page.getByRole("button", {name: "Search catalogues"}).click();
    await page.getByRole("link", {name: "Discovered publication"}).waitFor();
    assert.equal(await page.getByRole("link", {name: "DataCite", exact: true}).getAttribute("href"),
      "https://api.datacite.org/dois/10.5555%2Fbrowser.fixture");
    const discoveryBase = new URL(page.url()).origin + "/v1/libraries/" + scope;
    let savedKey;
    await page.route(discoveryBase + "/discovery/save", async route => {
      savedKey = route.request().headers()["idempotency-key"];
      const committed = await route.fetch();
      assert.equal(committed.status(), 201);
      await route.abort("connectionreset");
    }, {times: 1});
    const [savedReceipt] = await Promise.all([
      page.waitForResponse(response => response.url() === discoveryBase + "/receipts/" + savedKey),
      page.getByRole("button", {name: "Save to library"}).click()
    ]);
    assert.equal(savedReceipt.status(), 200);
    await page.getByRole("button", {name: "Saved", exact: true}).waitFor();
    assert.equal((await savedReceipt.json()).created, true);
    await page.getByRole("dialog", {name: "Discover sources"}).getByLabel("Research question").fill(question);
    const discoveryReads = [];
    await page.route(new URL(page.url()).origin + "/v1/libraries/" + scope + "/jobs/*", route => {
      discoveryReads.push(performance.now());
      if (discoveryReads.length > 1) return route.continue();
      return route.fulfill({status: 503, headers: {"retry-after": "1"}, json: {error: "Library database is temporarily unavailable"}});
    });
    await page.getByRole("button", {name: "Find sources for my question"}).click();
    await page.locator("#discoveryStatus").getByText("Waiting for the library to reconnect…", {exact: true}).waitFor();
    assert.equal(await page.getByRole("button", {name: "Cancel search"}).isVisible(), true);
    await page.getByRole("link", {name: "Discovered publication"}).waitFor();
    assert.ok(discoveryReads[1] - discoveryReads[0] >= 950, "The status retry waited for Retry-After");
    assert.equal(await page.getByRole("link", {name: "Crossref", exact: true}).getAttribute("href"),
      "https://api.crossref.org/works/10.5555%2Fbrowser.fixture");
    await page.getByText("Search terms", {exact: true}).click();
    await page.getByText("coastal field studies", {exact: true}).waitFor();
    await page.getByRole("button", {name: "Save to library"}).click();
    await page.getByRole("button", {name: "Already in library", exact: true}).waitFor();
    assert.deepEqual(queries, ["doi=10.5555%2Fbrowser.fixture", "q=coastal+field+studies"]);
    await page.getByRole("button", {name: "Open reference", exact: true}).click();
    await page.getByRole("dialog", {name: "Discover sources"}).waitFor({state: "hidden"});
    await page.waitForFunction(() => document.querySelector("#title").value === "Discovered publication");
    await page.locator("#catalogueEvidence").getByRole("link", {name: "Crossref", exact: true}).waitFor();
    await page.locator("#catalogueEvidence").getByRole("link", {name: "DataCite", exact: true}).waitFor();
    await page.getByLabel("Search titles").fill("Discovered publication");
    const publication = page.getByRole("button", {name: "Discovered publication", exact: true});
    await publication.waitFor();
    const [record] = (await db.list(null, "Discovered publication")).items;
    await db.patch(record.id, randomUUID(), record.revision, {
      zotero: {notes: [{title: "Zotero field note", text: "Field journal entry", html: "<script>window.unsafeImport = true</script>"}]},
      attachments: [{name: "Field copy.pdf", annotations: [{pageLabel: "4", text: "Quoted result", comment: "Review this measure"}]},
        {key: "LINK0001", mode: 2, status: "requires relink"}]
    });
    await publication.click();
    await page.getByText("Zotero field note", {exact: true}).click();
    await page.getByText("Field journal entry", {exact: true}).waitFor();
    await page.getByText("Field copy.pdf · p. 4", {exact: true}).click();
    await page.getByText("Review this measure", {exact: true}).waitFor();
    await page.getByText("Zotero attachment LINK0001 · requires relink", {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => window.unsafeImport), undefined);
    assert.equal(await page.locator("#importedEvidence script").count(), 0);
    const importedNoteId = randomUUID(), importedText = "A standalone field observation.";
    await db.put(importedNoteId, randomUUID(), 0, {title: "Standalone field note", type: "document",
      zotero: {type: "note", key: "SOLO0001",
        notes: [{id: importedNoteId, key: "SOLO0001", title: "Original observation", text: importedText}]}
    });
    await page.getByLabel("Search titles").fill("Standalone field note");
    await page.getByRole("button", {name: "Standalone field note", exact: true}).click();
    const shared = page.getByLabel("Shared note", {exact: true});
    await page.waitForFunction(text => {
      const note = document.querySelector("#note");
      return !note.disabled && note.value === text;
    }, importedText);
    await shared.fill("An edited field observation.");
    await page.getByText("Original observation", {exact: true}).click();
    await page.getByText(importedText, {exact: true}).waitFor();
    await page.setViewportSize({width: 390, height: 844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("button", {name: "Disconnect"}).click();
    await page.getByLabel("Access token").waitFor();
    assert.equal(await page.getByLabel("Access token").inputValue(), "");
    assert.deepEqual(faults, []);
  } finally {
    await browser.close();
  }
});

test("moving a reference to Trash and restoring it updates both open libraries", {timeout: 20000}, async t => {
  const scope = randomUUID(), token = randomUUID(), id = randomUUID(), title = "Reference with durable identity";
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  await db.put(id, randomUUID(), 0, {type: "book", title});
  const server = api(db, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await db.close(); });
  async function connect() {
    const page = await browser.newPage();
    const ready = page.waitForEvent("websocket", socket => socket.url().endsWith("/events")).then(socket =>
      socket.waitForEvent("framereceived", frame => JSON.parse(frame.payload).type === "ready"));
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: title, exact: true}).waitFor();
    await ready;
    return page;
  }
  const [page, peer] = await Promise.all([connect(), connect()]);
  const reference = where => where.getByRole("button", {name: title, exact: true});
  await reference(page).click();
  await page.getByRole("button", {name: "Move to Trash"}).click();
  await page.getByText("Reference moved to Trash.", {exact: true}).waitFor();
  await reference(peer).waitFor({state: "hidden"});
  await page.getByRole("button", {name: "Trash", exact: true}).click();
  await reference(page).click();
  await page.getByRole("button", {name: "Restore reference"}).waitFor();
  assert.equal(await page.getByLabel("Title", {exact: true}).isDisabled(), true);
  await page.getByRole("button", {name: "Restore reference"}).click();
  await page.getByText("Reference restored.", {exact: true}).waitFor();
  await reference(peer).waitFor();
  assert.equal((await db.get(id)).revision, 3);
  await page.getByRole("button", {name: "Trash", exact: true}).click();
  await reference(page).waitFor();
});

test("the inspector edits ordered CSL creators, dates and identifiers and renders them in citations", {timeout: 45000}, async t => {
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const firstAuthor = {given: "José", family: "Vega", "non-dropping-particle": "de", suffix: "Jr."};
  const originalDate = {"date-parts": [[1888]], circa: true};
  await db.put(id, randomUUID(), 0, {type: "book", title: "Working with sources", author: [firstAuthor],
    "original-date": originalDate, URL: "https://old.example/book", abstract: "Retain this field from the catalogue"});
  const server = api(db, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await db.close(); });
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "Working with sources", exact: true}).click();
  await page.getByText("Creators", {exact: true}).click();
  await page.getByRole("button", {name: "Add author", exact: true}).click();
  const organization = page.getByRole("group", {name: "Author 2", exact: true});
  await organization.getByLabel("Name type").selectOption("literal");
  await organization.getByLabel("Name", {exact: true}).fill("Équipe Documentation");
  await organization.getByRole("button", {name: "Move up"}).click();
  await page.getByRole("button", {name: "Add editor", exact: true}).click();
  const editor = page.getByRole("group", {name: "Editor 1", exact: true});
  await editor.getByLabel("Given name").fill("Anna");
  await editor.getByLabel("Family name").fill("Ivić");
  await page.getByText("Bibliographic details", {exact: true}).click();
  await page.getByLabel("Publisher", {exact: true}).fill("Fieldwork Press");
  await page.getByLabel("Publication date", {exact: true}).fill("2020-02-29 / 2021");
  await page.getByLabel("Accessed date", {exact: true}).fill("Spring 2022");
  await page.getByText("Identifiers and link", {exact: true}).click();
  await page.getByLabel("ISBN", {exact: true}).fill("978-0-306-40615-7");
  await page.getByLabel("URL", {exact: true}).fill("");
  await page.getByRole("button", {name: "Save reference"}).click();
  await page.getByText("Reference saved.", {exact: true}).waitFor();
  const {data, revision} = await db.get(id);
  assert.equal(revision, 2);
  assert.deepEqual(data.author, [{literal: "Équipe Documentation"}, firstAuthor]);
  assert.deepEqual(data.editor, [{given: "Anna", family: "Ivić"}]);
  assert.deepEqual(data.issued, {"date-parts": [[2020, 2, 29], [2021]]});
  assert.deepEqual(data["original-date"], originalDate);
  assert.deepEqual(data.accessed, {literal: "Spring 2022"});
  assert.equal(data.ISBN, "978-0-306-40615-7");
  assert.equal(data.abstract, "Retain this field from the catalogue");
  assert.equal(Object.hasOwn(data, "URL"), false);
  await page.getByRole("button", {name: "Generate APA citation"}).click();
  await page.waitForFunction(() => document.getElementById("citation").textContent.includes("Fieldwork Press"));
  await page.getByText("Portable citation marker", {exact: true}).click();
  const {items: [snapshot]} = decodeTransfer(await page.getByLabel("Marker", {exact: true}).inputValue());
  assert.deepEqual(snapshot.author, data.author);
  assert.deepEqual(snapshot.issued, data.issued);
  assert.equal(Object.hasOwn(snapshot, "URL"), false);
  await page.getByLabel("Search in").selectOption({label: "Reference details"});
  const search = page.getByLabel("Search reference details");
  await search.fill("Unmatched publisher");
  await page.getByText("No matching references.").waitFor();
  await search.fill("Equipe fieldwork");
  await page.getByRole("button", {name: "Working with sources", exact: true}).waitFor();
  const isbnSearch = page.waitForResponse(response => {
    const params = new URL(response.url()).searchParams;
    return response.ok() && params.get("mode") === "metadata" && params.get("q") === "ISBN 0-306-40615-2";
  });
  await search.fill("ISBN 0-306-40615-2");
  await isbnSearch;
  await page.getByRole("button", {name: "Working with sources", exact: true}).waitFor();
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("the inspector edits specialist creators and citation details across an offline save", {timeout: 45000}, async t => {
  const [scope, token, film, legal] = Array.from({length: 4}, randomUUID);
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const reader = await db.members.issue({name: "Citation reader", role: "reader"});
  await db.put(film, randomUUID(), 0, {type: "motion_picture", title: "Tidal survey reels",
    director: [{given: "Renée", family: "Okafor", "static-ordering": true}],
    "script-writer": [{literal: "Sounding Lab"}], medium: "Celluloid"});
  await db.put(legal, randomUUID(), 0, {type: "legal_case", title: "River Watch v. Land Office",
    authority: "Regional Court", jurisdiction: "South District", number: "42-R"});
  const server = api(db, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await db.close(); });
  async function connect(credential) {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(credential);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: "Tidal survey reels", exact: true}).click();
    await page.getByText("Creators", {exact: true}).click();
    return page;
  }
  const page = await connect(token);
  const viewer = await connect(reader.token);
  const director = where => where.getByRole("group", {name: "Director 1", exact: true}).getByLabel("Family name");
  assert.equal(await director(page).inputValue({timeout: 2500}), "Okafor");
  assert.equal(await director(viewer).isDisabled(), true);
  assert.equal(await viewer.getByLabel("Creator role", {exact: true}).isVisible(), false);
  assert.equal(await page.getByLabel("CSL item type").evaluate(input => [...input.list.options].some(option => option.value === "legal_case")), true);
  await page.getByText("Bibliographic details", {exact: true}).click();
  assert.equal(await page.getByLabel("Medium", {exact: true}).inputValue(), "Celluloid");
  await page.context().setOffline(true);
  await director(page).fill("Takahashi");
  await page.getByRole("group", {name: "Script writer 1", exact: true}).getByRole("button", {name: "Remove"}).click();
  await page.getByLabel("Creator role", {exact: true}).selectOption("producer");
  await page.getByRole("button", {name: "Add creator", exact: true}).click();
  const producer = page.getByRole("group", {name: "Producer 1", exact: true});
  assert.equal(await producer.getByLabel("Given name").evaluate(input => input === document.activeElement), true);
  await producer.getByLabel("Name type").selectOption("literal");
  await producer.getByLabel("Name", {exact: true}).fill("Survey Collective");
  await page.getByLabel("Medium", {exact: true}).fill("Restored film");
  await page.getByRole("button", {name: "Save reference"}).click();
  await page.getByText("Saved on this device. Waiting to sync.").waitFor();
  assert.equal((await db.get(film)).revision, 1);
  await db.patch(film, randomUUID(), 1, {"event-place": "Bristol"});
  await page.context().setOffline(false);
  await page.getByText("Reference saved.", {exact: true}).waitFor();
  const {data, revision} = await db.get(film);
  assert.equal(revision, 3);
  assert.deepEqual(data.director, [{given: "Renée", family: "Takahashi", "static-ordering": true}]);
  assert.equal(Object.hasOwn(data, "script-writer"), false);
  assert.deepEqual(data.producer, [{literal: "Survey Collective"}]);
  assert.equal(data.medium, "Restored film");
  assert.equal(data["event-place"], "Bristol");
  await viewer.waitForFunction(() => document.querySelector('[data-creators="director"] [data-name="family"]')?.value === "Takahashi");
  assert.equal(await viewer.getByRole("group", {name: "Producer 1", exact: true}).getByLabel("Name", {exact: true}).inputValue(), "Survey Collective");

  await page.getByLabel("Search in").selectOption({label: "Reference details"});
  const results = page.waitForResponse(response => {
    const query = new URL(response.url()).searchParams;
    return response.ok() && query.get("mode") === "metadata" && query.get("q") === "South District 42-R";
  });
  await page.getByLabel("Search reference details").fill("South District 42-R");
  assert.deepEqual((await (await results).json()).items.map(item => item.id), [legal]);
  await page.getByRole("button", {name: "River Watch v. Land Office", exact: true}).click();
  await page.getByRole("heading", {name: "River Watch v. Land Office", exact: true}).waitFor();
  assert.equal(await page.getByRole("group", {name: "Director 1", exact: true}).isVisible(), false);
  assert.equal(await page.getByLabel("Authority or court", {exact: true}).inputValue(), "Regional Court");
  assert.equal(await page.getByLabel("Jurisdiction", {exact: true}).inputValue(), "South District");
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("a queued catalogue save survives browser restart and recovers its receipt after a signing key change", {timeout: 35000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-discovery-outbox-"));
  const scope = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const editor = await db.members.issue({name: "Discovery editor", role: "editor"});
  const doi = "10.5555/catalogue-outbox", title = "Catalogue result before the outage";
  const missingDoi = "10.5555/catalogue-outbox-unsent", missingTitle = "Catalogue result staged offline";
  let library = libraryContext(db, scope, tokenDigest(randomUUID()), profile);
  const server = apiServer(id => id === scope ? library : null, {ready: async () => true, provider: null, discover: async params => {
    const identifier = params.get("doi");
    return {source: "crossref", results: [{
      data: {type: "article-journal", title: identifier === doi ? title : missingTitle, DOI: identifier, URL: "https://doi.org/" + identifier},
      evidence: {provider: "Crossref", url: "https://api.crossref.org/works/" + encodeURIComponent(identifier)}
    }]};
  }});
  let context;
  t.after(async () => {
    await context?.close();
    await server.shutdown();
    await db.close();
    await rm(profile, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port, base = origin + "/v1/libraries/" + scope;
  async function connect(page) {
    page.setDefaultTimeout(6000);
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(editor.token);
    await page.getByRole("button", {name: "Open library"}).click();
  }
  async function search(page, identifier, label) {
    await page.getByRole("button", {name: "Discover sources", exact: true}).click();
    await page.getByLabel("DOI or bibliographic query").fill(identifier);
    await page.getByRole("button", {name: "Search catalogues"}).click();
    await page.getByRole("link", {name: label}).waitFor();
  }

  context = await chromium.launchPersistentContext(profile);
  const first = context.pages()[0];
  let saveKey, committed;
  await first.route(base + "/discovery/save", async route => {
    if (!committed) {
      saveKey = route.request().headers()["idempotency-key"];
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      committed = await response.json();
    }
    await route.abort("connectionreset");
  });
  await first.route(base + "/receipts/*", route => route.abort("connectionreset"));
  await connect(first);
  await search(first, doi, title);
  const firstLookup = first.waitForEvent("requestfailed", request => request.url() === base + "/receipts/" + saveKey);
  await first.getByRole("button", {name: "Save to library"}).click();
  await firstLookup;
  await first.getByRole("dialog", {name: "Discover sources"}).getByRole("button", {name: "Close"}).click();
  await first.locator("#editQueue").getByText(title + " · Waiting to sync", {exact: true}).waitFor();
  await search(first, missingDoi, missingTitle);
  await context.setOffline(true);
  await first.getByRole("button", {name: "Save to library"}).click();
  await first.getByRole("button", {name: "Queued", exact: true}).waitFor();
  const draftsForOlderClient = await first.evaluate(scope => new Promise((resolve, reject) => {
    const open = indexedDB.open("metis-reference-edits");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const store = open.result;
      const read = store.transaction("edits", "readonly").objectStore("edits").index("scope").getAll(scope);
      read.onerror = () => { store.close(); reject(read.error); };
      read.onsuccess = () => { store.close(); resolve(read.result); };
    };
  }), "/v1/libraries/" + scope + "/" + tokenDigest(editor.token));
  assert.deepEqual(draftsForOlderClient, []);
  await context.close();

  library = libraryContext(db, scope, tokenDigest(randomUUID()), profile);
  context = await chromium.launchPersistentContext(profile);
  const second = context.pages()[0];
  const responses = [];
  await second.route(base + "/receipts/" + saveKey, route => route.fulfill({status: 503, json: {error: "Gateway restarting"}}), {times: 1});
  second.on("response", response => {
    if ((response.url() === base + "/discovery/save" && response.request().headers()["idempotency-key"] === saveKey) ||
        response.url() === base + "/receipts/" + saveKey) responses.push(response.status());
  });
  await connect(second);
  await second.getByText("Edits remain on this device. Sync will retry when the library is reachable.").waitFor();
  await second.locator("#editQueue").getByText(title + " · Waiting to sync", {exact: true}).waitFor();
  await second.getByRole("button", {name: "Retry sync"}).click();
  await second.getByText("Reference saved.", {exact: true}).waitFor();
  assert.deepEqual(responses, [400, 503, 400, 200]);
  await second.locator("#editQueue").getByText(missingTitle + " · Choose a valid discovery result for this library", {exact: true}).waitFor();
  assert.equal(await second.locator("#editQueue").getByText(title, {exact: false}).count(), 0);
  assert.deepEqual(await db.changes("0"), [committed]);
  assert.equal((await db.get(committed.id)).data.catalogueEvidence.doi, doi);
});

test("metadata staged offline survives a browser restart, an ambiguous response and a conflict", {timeout: 60000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-offline-"));
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  await db.put(id, randomUUID(), 0, {type: "book", title: "Shared library reference", DOI: "10.5100/original"});
  const server = api(db, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  let context;
  t.after(async () => {
    await context?.close();
    await rm(profile, {recursive: true, force: true});
    await server.shutdown();
    await db.close();
  });
  async function signIn(page, credential = token) {
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(credential);
    await page.getByRole("button", {name: "Open library"}).click();
  }
  const title = page => page.getByLabel("Title", {exact: true});
  context = await chromium.launchPersistentContext(profile);
  const first = context.pages()[0];
  await signIn(first);
  await first.getByRole("button", {name: "Shared library reference"}).click();
  await title(first).waitFor();
  await context.setOffline(true);
  await title(first).fill("Title written offline");
  await first.getByText("Identifiers and link", {exact: true}).click();
  await first.getByLabel("DOI", {exact: true}).fill("");
  await first.getByLabel("ISSN", {exact: true}).fill("1000-1234");
  await first.getByRole("button", {name: "Save reference"}).click();
  await first.getByText("Saved on this device. Waiting to sync.").waitFor();
  await first.getByRole("heading", {name: "Pending reference edits"}).waitFor();
  assert.equal((await db.get(id)).revision, 1);
  await context.close();
  await db.patch(id, randomUUID(), 1, {type: "report"});

  context = await chromium.launchPersistentContext(profile);
  const second = context.pages()[0];
  const endpoint = "**/items/" + id;
  let dropped = false;
  await second.route(endpoint, async route => {
    if (route.request().method() !== "PATCH" || dropped) return route.continue();
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    dropped = true;
    await route.abort("connectionreset");
  });
  await signIn(second);
  await second.getByText("Edits remain on this device.", {exact: false}).waitFor();
  assert.equal(dropped, true);
  assert.equal((await db.get(id)).revision, 3);
  await second.getByRole("button", {name: "Retry sync"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor({state: "hidden"});
  assert.equal((await db.get(id)).revision, 3);
  await second.getByRole("button", {name: "Title written offline"}).click();
  await title(second).waitFor();
  assert.equal(await second.getByLabel("CSL item type").inputValue(), "report");
  assert.equal(Object.hasOwn((await db.get(id)).data, "DOI"), false);
  assert.equal((await db.get(id)).data.ISSN, "1000-1234");

  await context.setOffline(true);
  await title(second).fill("Another offline draft");
  await second.getByText("Identifiers and link", {exact: true}).click();
  await second.getByLabel("ISSN", {exact: true}).fill("");
  await second.getByRole("button", {name: "Save reference"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor();
  await db.patch(id, randomUUID(), 3, {title: "Concurrent server title", ISSN: "2000-4321", URL: "https://retained.example"});
  await context.setOffline(false);
  await second.getByText("These fields changed while you were editing.").waitFor();
  assert.match(await second.locator("#conflictFields").innerText(), /Concurrent server title.*Another offline draft/);
  assert.match(await second.locator("#conflictFields").innerText(), /2000-4321.*Remove field/);
  await signIn(second);
  await second.getByRole("button", {name: "Open draft"}).click();
  assert.equal(await title(second).inputValue(), "Another offline draft");
  assert.equal(await second.getByLabel("ISSN", {exact: true}).inputValue(), "");
  assert.equal(await second.getByLabel("URL", {exact: true}).isDisabled(), true);
  await second.getByRole("button", {name: "Use my values"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor({state: "hidden"});
  assert.equal((await db.get(id)).data.title, "Another offline draft");
  assert.equal(Object.hasOwn((await db.get(id)).data, "ISSN"), false);
  assert.equal((await db.get(id)).data.URL, "https://retained.example");

  const editor = await db.members.issue({name: "Offline editor", role: "editor"});
  await signIn(second, editor.token);
  await second.getByRole("button", {name: "Another offline draft"}).click();
  await title(second).waitFor();
  await context.setOffline(true);
  await title(second).fill("Draft after access was revoked");
  await second.getByRole("button", {name: "Save reference"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor();
  await db.members.revoke(editor.id);
  await context.setOffline(false);
  await second.getByText("Sync was refused. You can download your draft.").waitFor();
  assert.equal((await db.get(id)).data.title, "Another offline draft");
  await signIn(second, token);
  await second.getByRole("button", {name: "Another offline draft"}).waitFor();
  assert.equal(await second.getByRole("heading", {name: "Pending reference edits"}).isVisible(), false);
  await signIn(second, editor.token);
  const downloadPromise = second.waitForEvent("download");
  await second.getByRole("button", {name: "Download draft"}).click();
  const stream = await (await downloadPromise).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(JSON.parse(Buffer.concat(chunks)).fields.title, "Draft after access was revoked");
});

test("offline reference drafts update another tab without replacing its unsaved fields", {timeout: 20000}, async t => {
  const [scope, token, item] = Array.from({length: 3}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const title = "Shared reference in two tabs";
  await library.put(item, randomUUID(), 0, {type: "book", title});
  const other = await library.members.issue({name: "Separate credential", role: "editor"});
  const server = api(library, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await library.close(); });
  const context = await browser.newContext();
  async function open(credential) {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(credential);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: title, exact: true}).click();
    await page.getByLabel("Title", {exact: true}).waitFor();
    return page;
  }
  const [first, peer, isolated] = await Promise.all([open(token), open(token), open(other.token)]);
  const label = page => page.getByLabel("Title", {exact: true});
  const pending = page => page.getByRole("heading", {name: "Pending reference edits", exact: true});
  await context.setOffline(true);
  await label(peer).fill("Unsaved second-tab title");
  const draftTitle = "First tab's staged title";
  await label(first).fill(draftTitle);
  await first.getByRole("button", {name: "Save reference", exact: true}).click();
  await peer.getByText(draftTitle + " · Waiting to sync", {exact: true}).waitFor();
  assert.equal(await label(peer).inputValue(), "Unsaved second-tab title");
  assert.equal(await pending(isolated).isVisible(), false);

  await peer.getByRole("button", {name: "Open draft", exact: true}).click();
  assert.equal(await label(peer).inputValue(), draftTitle);
  first.once("dialog", dialog => dialog.accept());
  await first.getByRole("button", {name: "Discard", exact: true}).click();
  await pending(peer).waitFor({state: "hidden"});
  await peer.waitForFunction(expected => document.getElementById("title").value === expected, title);
  assert.equal((await library.get(item)).revision, 1);
});

test("shared notes merge remote edits around committed IME composition", {timeout: 30000}, async t => {
  const [scope, owner, id] = Array.from({length: 3}, randomUUID);
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const remote = new Y.Doc();
  let server, browser;
  t.after(async () => {
    remote.destroy();
    await browser?.close();
    if (server?.listening) await server.shutdown();
    await db.close();
  });
  const title = "Shared source in Japanese", original = "A note at the archive";
  const body = remote.getText("body");
  body.insert(0, original);
  await db.put(id, randomUUID(), 0, {type: "book", title});
  await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(remote)));
  const member = await db.members.issue({name: "Note collaborator", role: "editor"});
  server = api(db, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const notePath = `/v1/libraries/${scope}/notes/${id}`;
  browser = await chromium.launch();
  const writer = await browser.newPage(), peer = await browser.newPage();
  const writes = [];
  writer.on("request", request => {
    if (request.method() === "PUT" && new URL(request.url()).pathname === notePath) writes.push(request);
  });
  await writer.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...key) {
      if (this.name === "notes" && Number.isInteger(value?.revision)) window.metisReceivedNoteRevision = value.revision;
      return put.call(this, value, ...key);
    };
  });
  async function openNote(page, token) {
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: title, exact: true}).click();
    await page.getByText("Connected", {exact: true}).waitFor();
  }
  await Promise.all([openNote(writer, owner), openNote(peer, member.token)]);
  const note = writer.getByLabel("Shared note", {exact: true});
  const input = await writer.context().newCDPSession(writer);
  const compose = text => input.send("Input.imeSetComposition", {text, selectionStart: text.length, selectionEnd: text.length});
  const waitForRemote = revision => writer.waitForFunction(expected => window.metisReceivedNoteRevision >= expected, revision);
  await note.evaluate(editor => { editor.focus(); editor.setSelectionRange(2, 6); });
  await compose("よや");
  assert.equal(await note.inputValue(), "A よや at the archive");
  body.insert(0, "Peer: ");
  const first = await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(remote)));
  await waitForRemote(first);
  assert.equal(await note.inputValue(), "A よや at the archive");
  body.insert(body.length, "!");
  const second = await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(remote)));
  await waitForRemote(second);
  await peer.waitForFunction(() => document.getElementById("note").value === "Peer: A note at the archive!");
  assert.equal(writes.length, 0);
  await input.send("Input.insertText", {text: "予約"});
  const committed = "Peer: A 予約 at the archive!";
  await peer.waitForFunction(text => document.getElementById("note").value === text, committed);
  assert.equal(await note.inputValue(), committed);
  assert.equal(await note.evaluate(editor => editor.selectionStart), committed.indexOf(" at the archive"));
  assert.equal(writes.length, 1);

  await compose("かき");
  const afterCommit = await db.note(id);
  Y.applyUpdate(remote, Buffer.from(afterCommit.snapshot, "base64"));
  body.insert(body.length, " Confirmed.");
  const third = await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(remote)));
  await waitForRemote(third);
  assert.equal(await note.inputValue(), "Peer: A 予約かき at the archive!");
  await compose("");
  await writer.waitForFunction(text => document.getElementById("note").value === text, committed + " Confirmed.");
  assert.equal((await db.note(id)).revision, third);
  assert.equal(writes.length, 1);

  await writer.context().setOffline(true);
  await note.evaluate(editor => editor.setSelectionRange(editor.value.length, editor.value.length));
  await compose(" ちょうさ");
  await input.send("Input.insertText", {text: " 調査"});
  await writer.getByRole("heading", {name: "Pending shared notes"}).waitFor();
  assert.equal(await peer.getByLabel("Shared note", {exact: true}).inputValue(), committed + " Confirmed.");
  await writer.context().setOffline(false);
  await writer.evaluate(() => window.dispatchEvent(new Event("online")));
  await peer.waitForFunction(text => document.getElementById("note").value === text, committed + " Confirmed. 調査");
  await writer.getByRole("heading", {name: "Pending shared notes"}).waitFor({state: "hidden"});
});

test("silent live connections resume missed changes and sync a queued note", {timeout: 35000}, async t => {
  const [scope, owner, id] = Array.from({length: 3}, randomUUID);
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const original = new Y.Doc();
  let server, browser;
  t.after(async () => {
    original.destroy();
    await browser?.close();
    if (server?.listening) await server.shutdown();
    await db.close();
  });
  await db.put(id, randomUUID(), 0, {type: "book", title: "Shared reference"});
  original.getText("body").insert(0, "Shared note\n");
  await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(original)));
  server = api(db, scope, owner, undefined, null, null);
  browser = await chromium.launch();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const path = "/v1/libraries/" + scope;
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.clock.install();
  const connections = {events: [], notes: []};
  let blockFirstConnections = false, rejectWrites = false, blockedNoteWrites = 0, supportsHeartbeat = true;
  // Exercise heartbeat recovery through the socket when the HTTP feeds are also unreachable.
  await page.route(url => [path + "/changes", path + "/notes/" + id + "/changes"].includes(url.pathname), route => route.abort());
  await page.routeWebSocket(url => [path + "/events", path + "/notes/" + id].includes(url.pathname), client => {
    const channel = client.url().endsWith("/events") ? "events" : "notes";
    const entry = {initial: connections[channel].length === 0};
    connections[channel].push(entry);
    const upstream = client.connectToServer();
    client.onMessage(payload => {
      const message = JSON.parse(payload.toString());
      if (message.type === "auth") {
        entry.after = message.after;
        entry.requestedHeartbeat = message.heartbeat;
      }
      upstream.send(payload);
    });
    upstream.onMessage(payload => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === "heartbeat") {
        if (!supportsHeartbeat) return;
        entry.heartbeatMs = frame.intervalMs;
      }
      if (frame.type === "ready") entry.cursor = frame.cursor;
      if (frame.type === "snapshot") {
        entry.revision ??= frame.revision;
        if (!entry.initial) rejectWrites = false;
      }
      if (!entry.initial || !blockFirstConnections) client.send(payload);
    });
  });
  await page.route(origin + path + "/notes/" + id, async route => {
    if (rejectWrites && route.request().method() === "PUT") {
      blockedNoteWrites++;
      await route.fulfill({status: 503, json: {error: "Gateway unavailable"}});
    } else await route.continue();
  });
  async function openNote(title) {
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(owner);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("button", {name: title, exact: true}).click();
    await page.getByText("Connected", {exact: true}).waitFor();
  }
  await openNote("Shared reference");
  const note = page.getByLabel("Shared note", {exact: true});
  assert.equal(await note.inputValue(), "Shared note\n");
  for (const deadline = Date.now() + 5000; !connections.events[0]?.heartbeatMs && Date.now() < deadline;) await delay(25);
  assert.deepEqual(connections.events[0], {initial: true, after: undefined, requestedHeartbeat: true, heartbeatMs: 15000, cursor: "1"});
  assert.deepEqual(connections.notes[0], {initial: true, after: undefined, requestedHeartbeat: true, heartbeatMs: 15000, revision: 1});

  blockFirstConnections = rejectWrites = true;
  const body = original.getText("body");
  body.insert(body.length, "Peer conclusion\n");
  await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(original)));
  await db.patch(id, randomUUID(), 1, {title: "Updated while disconnected"});
  await note.fill("Local introduction\nShared note\n");
  const pending = page.getByRole("heading", {name: "Pending shared notes"});
  await pending.waitFor();
  assert.ok(blockedNoteWrites > 0);
  assert.equal((await db.note(id)).revision, 2);
  await page.clock.fastForward(30_000);
  assert.equal(connections.events.length, 1);
  assert.equal(connections.notes.length, 1);
  await page.clock.fastForward(6000);
  await page.clock.runFor(4500);
  await page.getByRole("button", {name: "Updated while disconnected", exact: true}).waitFor();
  await pending.waitFor({state: "hidden"});
  await page.waitForFunction(() => document.getElementById("note").value === "Local introduction\nShared note\nPeer conclusion\n");
  assert.equal(connections.events[1].after, "1");
  assert.equal(connections.notes[1].revision, 2);
  assert.equal((await db.note(id)).revision, 3);

  // Gateways from before the heartbeat protocol still serve live connections.
  supportsHeartbeat = false;
  const previousCounts = [connections.events.length, connections.notes.length];
  await openNote("Updated while disconnected");
  await page.clock.fastForward(40_000);
  assert.deepEqual([connections.events.length, connections.notes.length], previousCounts.map(count => count + 1));
  assert.equal(await note.inputValue(), "Local introduction\nShared note\nPeer conclusion\n");
});

for (const desktop of [false, true]) test(`${desktop ? "shared desktop" : "browser"} follows changes over HTTP and resumes its WebSocket without duplicates`,
  {timeout: 35000}, async t => {
    const [scope, owner, item, annotation] = Array.from({length: 4}, randomUUID);
    const root = await mkdtemp(join(tmpdir(), "metis-change-fallback-"));
    const db = await openLibrary(process.env.DATABASE_URL, scope);
    const sha256 = "e".repeat(64);
    const initial = await db.put(item, randomUUID(), 0, {type: "report", title: "Survey", attachments: [{sha256}]});
    const reader = await db.members.issue({role: "reader", name: "Remote investigator"});
    const upstream = apiServer(id => id === scope ? libraryContext(db, scope, tokenDigest(owner), root) : null,
      {ready: async () => true, provider: null, discover: null});
    const browser = await chromium.launch();
    let relay, local;
    t.after(async () => {
      await browser.close();
      await local?.shutdown();
      relay?.close();
      await upstream.shutdown();
      await db.close();
      await rm(root, {recursive: true, force: true});
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = "http://127.0.0.1:" + upstream.address().port;
    const held = new Map();
    const requested = [];
    function waitAt(cursor) {
      if (!held.has(cursor)) held.set(cursor, Promise.withResolvers());
      return held.get(cursor);
    }
    upstream.prependListener("request", (request, response) => {
      const url = new URL(request.url, origin);
      if (url.pathname !== `/v1/libraries/${scope}/changes`) return;
      const after = url.searchParams.get("after");
      requested.push(after);
      if (url.searchParams.has("wait")) waitAt(after).resolve({response, closed: once(response, "close")});
    });

    const page = await browser.newPage();
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => {
      window.receivedMarks = [];
      window.addEventListener("metis-annotation-changes", ({detail}) => window.receivedMarks.push(...detail.map(change => change.id)));
    });
    let workspaceOrigin = origin;
    const staleCursor = String(BigInt(initial.cursor) + 30n);
    if (desktop) {
      relay = hostedWorkspace(root);
      await relay.connect({origin, library: scope, token: reader.token});
      local = apiServer(() => null, {desktopWorkspace: relay, ready: async () => true, provider: null, discover: null});
      local.listen(0, "127.0.0.1");
      await once(local, "listening");
      workspaceOrigin = "http://127.0.0.1:" + local.address().port;
      await page.addInitScript(credentials => {
        window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
      }, relay.session);
      await page.goto(workspaceOrigin + "/ready");
      await page.evaluate(async ({draftKey, cursor}) => {
        const cache = await caches.open("metis-shared-events-" + draftKey);
        await cache.put("/_offline/changes/head", new Response(cursor));
      }, {draftKey: relay.session.draftKey, cursor: staleCursor});
    }

    const socketAuth = Promise.withResolvers(), socketReplay = Promise.withResolvers();
    let allowSocket = false;
    await page.routeWebSocket(url => url.pathname.endsWith(`/libraries/${scope}/events`), client => {
      if (!allowSocket) return client.close();
      const server = client.connectToServer();
      client.onMessage(data => {
        const auth = JSON.parse(data.toString());
        if (auth.type === "auth") socketAuth.resolve({cursor: auth.after, forward: () => server.send(data), client});
        else server.send(data);
      });
      server.onMessage(data => {
        const message = JSON.parse(data.toString());
        client.send(data);
        if (message.type === "changes") socketReplay.resolve(message);
      });
    });
    await page.goto(workspaceOrigin);
    if (!desktop) {
      await page.getByLabel("Library ID").fill(scope);
      await page.getByLabel("Access token").fill(reader.token);
      await page.getByRole("button", {name: "Open library"}).click();
    }
    await page.getByRole("button", {name: "Survey", exact: true}).click();
    const first = await waitAt(initial.cursor).promise;
    if (desktop) {
      assert.deepEqual(requested.slice(0, 2), [staleCursor, "0"]);
      // Ordinary desktop reads time out after eight seconds.
      await delay(8300);
      assert.equal(first.response.destroyed, false);
      assert.equal(first.response.writableEnded, false);
    }
    const updated = await db.patch(item, randomUUID(), initial.revision, {title: "Updated through the HTTP feed"});
    await page.getByRole("button", {name: "Updated through the HTTP feed", exact: true}).waitFor();
    await waitAt(updated.cursor).promise;

    allowSocket = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const auth = await socketAuth.promise;
    assert.equal(auth.cursor, updated.cursor);
    const marked = await db.annotations.write(item, annotation, randomUUID(), {kind: "page-note", comment: "Follow-up",
      page: 1, attachment: sha256, baseRevision: 0});
    await page.waitForFunction(id => window.receivedMarks.includes(id), annotation);
    const pending = await waitAt(marked.cursor).promise;
    auth.forward();
    assert.deepEqual((await socketReplay.promise).changes, [marked]);
    await pending.closed;
    assert.equal(pending.response.writableEnded, false, "The WebSocket should cancel the held HTTP request");
    const resumed = await db.patch(item, randomUUID(), updated.revision, {title: "Updated through the restored socket"});
    await page.getByRole("button", {name: "Updated through the restored socket", exact: true}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.receivedMarks), [annotation]);

    if (desktop) {
      allowSocket = false;
      await auth.client.close();
      await waitAt(resumed.cursor).promise;
      await db.members.revoke(reader.id);
      await page.getByText("This shared library credential no longer has access.", {exact: true}).waitFor();
    }
  });

test("browser and shared desktop notes merge concurrent edits over HTTP and hand back to a socket", {timeout: 35000}, async t => {
  const [scope, owner, item] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-note-fallback-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const replica = await openLibrary(process.env.DATABASE_URL, scope);
  const editor = await db.members.issue({role: "editor", name: "Desktop collaborator"});
  const [first, second] = [api(db, scope, owner, root, null, null), api(replica, scope, owner, root, null, null)];
  const relay = hostedWorkspace(root);
  const local = apiServer(() => null, {desktopWorkspace: relay, ready: async () => true, provider: null, discover: null});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    relay.close();
    await Promise.all([first.shutdown(), second.shutdown(), local.shutdown()]);
    await Promise.all([db.close(), replica.close()]);
    await rm(root, {recursive: true, force: true});
  });
  const [origin, otherOrigin, desktopOrigin] = await Promise.all([first, second, local].map(async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }));
  const waits = new Map();
  function waitAt(revision) {
    if (!waits.has(revision)) waits.set(revision, Promise.withResolvers());
    return waits.get(revision);
  }
  const path = `/v1/libraries/${scope}/notes/${item}`;
  second.prependListener("request", (request, response) => {
    const url = new URL(request.url, otherOrigin);
    if (url.pathname === path + "/changes" && url.searchParams.has("wait")) {
      waitAt(Number(url.searchParams.get("after"))).resolve({response, closed: once(response, "close")});
    }
  });
  await db.put(item, randomUUID(), 0, {type: "report", title: "Collaborative survey"});
  const original = new Y.Doc();
  const saved = "Measurements from the survey.\n".repeat(256);
  original.getText("body").insert(0, saved);
  await db.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(original)));
  original.destroy();
  await relay.connect({origin: otherOrigin, library: scope, token: editor.token});
  const desktop = await browser.newPage(), web = await browser.newPage();
  await desktop.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, relay.session);

  const editedTogether = Promise.withResolvers(), receivedDelta = Promise.withResolvers();
  let arrived = 0, allowDesktopSocket = false;
  for (const page of [web, desktop]) {
    page.setDefaultTimeout(8000);
    await page.routeWebSocket(url => url.pathname.endsWith(path), socket => {
      if (page === desktop && allowDesktopSocket) socket.connectToServer();
      else return socket.close();
    });
    await page.route(url => url.pathname.endsWith(path), async route => {
      if (route.request().method() === "PUT" && arrived < 2) {
        if (++arrived === 2) editedTogether.resolve();
        await editedTogether.promise;
      }
      await route.continue();
    });
    page.on("response", response => {
      if (response.status() !== 200 || !new URL(response.url()).pathname.endsWith(path + "/changes")) return;
      void response.json().then(frame => {
        if (frame.type === "delta") receivedDelta.resolve(frame);
      }).catch(() => {});
    });
  }
  await Promise.all([web.goto(origin), desktop.goto(desktopOrigin)]);
  await web.getByLabel("Library ID").fill(scope);
  await web.getByLabel("Access token").fill(owner);
  await web.getByRole("button", {name: "Open library"}).click();
  async function value(page, expected) {
    await page.waitForFunction(text => document.querySelector("#note").value === text, expected);
  }
  await Promise.all([web, desktop].map(async page => {
    await page.getByRole("button", {name: "Collaborative survey", exact: true}).click();
    await value(page, saved);
  }));

  const opening = "Methods.\n", closing = "Conclusions.\n";
  await Promise.all([web.getByLabel("Shared note", {exact: true}).fill(opening + saved),
    desktop.getByLabel("Shared note", {exact: true}).fill(saved + closing)]);
  const final = opening + saved + closing;
  await Promise.all([value(web, final), value(desktop, final)]);
  assert.equal(arrived, 2);
  assert.ok((await receivedDelta.promise).update.length < Buffer.byteLength(saved));
  const {revision} = await db.note(item);
  // Wait for the desktop to start its next hold at the merged revision.
  const held = await waitAt(revision).promise;
  allowDesktopSocket = true;
  await desktop.evaluate(() => window.dispatchEvent(new Event("online")));
  await held.closed;
  assert.equal(held.response.writableEnded, false);
  const next = "Further observation.\n";
  await web.getByLabel("Shared note", {exact: true}).fill(final + next);
  await value(desktop, final + next);
  const reconstructed = new Y.Doc();
  try {
    Y.applyUpdate(reconstructed, Buffer.from((await replica.note(item)).snapshot, "base64"));
    assert.equal(reconstructed.getText("body").toString(), final + next);
  } finally { reconstructed.destroy(); }
});

test("shared notes survive a device storage failure while switching references", {timeout: 30000}, async t => {
  const [scope, owner, item, other] = Array.from({length: 4}, randomUUID);
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server?.listening) await server.shutdown();
    await db.close();
  });
  await db.put(item, randomUUID(), 0, {type: "book", title: "Research notes"});
  await db.put(other, randomUUID(), 0, {type: "book", title: "Another reference"});
  const introduction = "Previous measurements\n";
  const initial = new Y.Doc();
  initial.getText("body").insert(0, introduction);
  await db.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(initial)));
  initial.destroy();
  server = api(db, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(owner);
  await page.getByRole("button", {name: "Open library"}).click();
  const original = page.getByRole("button", {name: "Research notes", exact: true});
  const alternate = page.getByRole("button", {name: "Another reference", exact: true});
  const note = page.getByLabel("Shared note", {exact: true});
  await original.click();
  await page.getByText("Connected", {exact: true}).waitFor();
  assert.equal(await note.inputValue(), introduction);
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add;
    window.metisNoteStorageBlocked = true;
    IDBObjectStore.prototype.add = function (...args) {
      if (window.metisNoteStorageBlocked && this.name === "pending") this.transaction.abort();
      else return add.apply(this, args);
    };
  });
  const draft = introduction + "Measurements from the archive";
  await note.fill(draft);
  await page.getByText(/Device storage unavailable/).waitFor();
  await alternate.click();
  await page.getByRole("heading", {name: "Another reference", exact: true}).waitFor();
  assert.equal(await note.inputValue(), "");
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode, options) {
      if (this.name === "metis-shared-notes" && mode === "readonly") {
        IDBDatabase.prototype.transaction = transaction;
        window.metisNoteReadBlocked = true;
        throw new DOMException("Test device storage failure", "InvalidStateError");
      }
      return transaction.call(this, stores, mode, options);
    };
  });
  const savedDraft = page.waitForEvent("download");
  await page.getByRole("button", {name: "Download note"}).click();
  assert.equal(await readFile(await (await savedDraft).path(), "utf8"), draft);
  assert.equal(await page.evaluate(() => window.metisNoteReadBlocked), true);

  await original.click();
  await page.waitForFunction(text => document.getElementById("note").value === text, draft);
  const final = draft + " and an additional observation";
  await note.fill(final);
  await alternate.click();
  await page.getByRole("heading", {name: "Another reference", exact: true}).waitFor();
  const synced = page.waitForResponse(response => response.request().method() === "PUT" &&
    new URL(response.url()).pathname === `/v1/libraries/${scope}/notes/${item}` && response.ok());
  await page.evaluate(() => { window.metisNoteStorageBlocked = false; });
  await synced;
  await page.getByRole("heading", {name: "Pending shared notes"}).waitFor({state: "hidden"});
  const merged = new Y.Doc();
  try {
    Y.applyUpdate(merged, Buffer.from((await db.note(item)).snapshot, "base64"));
    assert.equal(merged.getText("body").toString(), final);
  } finally { merged.destroy(); }
  assert.equal(await note.inputValue(), "");
});

test("queued shared notes replay after restart, keep Unicode intact and can be recovered after revocation", {timeout: 90000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-note-outbox-"));
  const scope = randomUUID(), owner = randomUUID(), id = randomUUID();
  const title = "Shared field notes";
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const editor = await db.members.issue({name: "Note editor", role: "editor"});
  await db.put(id, randomUUID(), 0, {type: "book", title});
  const base = new Y.Doc();
  base.getText("body").insert(0, "Original 😀\n");
  await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(base)));
  const legacy = new Y.Doc();
  Y.applyUpdate(legacy, Y.encodeStateAsUpdate(base));
  legacy.getText("body").insert(legacy.getText("body").length, "Legacy offline note\n");
  const legacyUpdate = [...Y.encodeStateAsUpdate(legacy)];
  base.destroy();
  legacy.destroy();
  const server = api(db, scope, owner, undefined, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  let context;
  t.after(async () => {
    await context?.close();
    await server.shutdown();
    await db.close();
    await rm(profile, {recursive: true, force: true});
  });
  const start = async () => {
    context = await chromium.launchPersistentContext(profile);
    const page = context.pages()[0];
    await page.goto(origin);
    return page;
  };
  async function signIn(page, token) {
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
  }
  const note = page => page.getByLabel("Shared note", {exact: true});
  const pending = page => page.getByRole("heading", {name: "Pending shared notes"});
  async function serverDoc() {
    const {revision, snapshot} = await db.note(id);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
    return {revision, doc, text: doc.getText("body").toString()};
  }
  const first = await start();
  const storageKey = "/v1/libraries/" + scope + "/notes/" + id + "/" + createHash("sha256").update(editor.token).digest("base64");
  await first.evaluate(({key, bytes}) => new Promise((resolve, reject) => {
    const request = indexedDB.open("metis-shared-notes", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("notes");
    request.onsuccess = () => {
      const connection = request.result;
      const tx = connection.transaction("notes", "readwrite");
      tx.objectStore("notes").put(Uint8Array.from(bytes), key);
      tx.oncomplete = () => { connection.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
    request.onerror = () => reject(request.error);
  }), {key: storageKey, bytes: legacyUpdate});
  await signIn(first, editor.token);
  await first.getByRole("button", {name: title}).click();
  await first.getByText("Note synced", {exact: true}).waitFor();
  assert.equal(await note(first).inputValue(), "Original 😀\nLegacy offline note\n");
  await context.setOffline(true);
  await first.evaluate(() => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function(...args) {
      if (this.name !== "pending") return add.apply(this, args);
      IDBObjectStore.prototype.add = add;
      this.transaction.abort();
    };
  });
  await note(first).fill("Original 😁\nLegacy offline note\n");
  await first.getByText("Device storage unavailable. Retrying local save.").waitFor();
  const pasted = "🧪".repeat(75000);
  const local = "Original 😁" + pasted + "\nLegacy offline note\n";
  await note(first).fill(local);
  await first.getByText("Saved on this device", {exact: true}).waitFor();
  await pending(first).waitFor();
  assert.equal(await note(first).inputValue(), local);
  await context.close();
  const peer = await serverDoc();
  assert.equal(peer.text, "Original 😀\nLegacy offline note\n");
  const body = peer.doc.getText("body");
  body.insert(body.length, "Collaborator's line\n");
  await db.mergeNote(id, Buffer.from(Y.encodeStateAsUpdate(peer.doc)));
  peer.doc.destroy();

  const second = await start();
  const revisions = [];
  await second.route("**/notes/" + id, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    const wire = route.request().postDataJSON();
    assert.ok(Buffer.from(wire.update, "base64").length <= 256 * 1024);
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    revisions.push((await response.json()).revision);
    if (revisions.length === 1) await route.abort("connectionreset");
    else await route.fulfill({response});
  });
  await signIn(second, editor.token);
  await second.getByText("Notes remain on this device. Waiting to sync.").waitFor();
  await second.getByRole("button", {name: "Retry note sync"}).click();
  await pending(second).waitFor({state: "hidden"});
  assert.ok(revisions.length >= 3, "The large edit should be replayed in bounded batches");
  assert.equal(revisions[0], revisions[1], "Losing the response should not create another revision");
  const merged = await serverDoc();
  assert.equal(merged.text, local + "Collaborator's line\n");
  merged.doc.destroy();

  await second.getByRole("button", {name: title}).click();
  await second.getByText("Connected", {exact: true}).waitFor();
  await context.setOffline(true);
  await note(second).fill("Private unsynced note 🔒");
  await pending(second).waitFor();
  await context.close();
  await db.members.revoke(editor.id);
  const third = await start();
  await signIn(third, owner);
  await third.getByRole("button", {name: title}).waitFor();
  assert.equal(await pending(third).isVisible(), false);
  await third.reload();
  await signIn(third, editor.token);
  await pending(third).waitFor();
  const downloading = third.waitForEvent("download");
  await third.getByRole("button", {name: "Download note"}).click();
  const file = await (await downloading).createReadStream();
  const chunks = [];
  for await (const chunk of file) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString("utf8"), "Private unsynced note 🔒");
  const unchanged = await serverDoc();
  assert.equal(unchanged.revision, merged.revision);
  unchanged.doc.destroy();
});

test("an offline reference package stays with its credential and recovers its original receipt after restart", {timeout: 45000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-package-outbox-"));
  const [scope, owner, item, annotation] = Array.from({length: 4}, randomUUID);
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const other = await db.members.issue({name: "Separate package editor", role: "editor"});
  const server = api(db, scope, owner, profile, null, null);
  let context;
  t.after(async () => {
    await context?.close();
    await server.shutdown();
    await db.close();
    await rm(profile, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port, base = origin + "/v1/libraries/" + scope;
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const title = "Package staged while offline", name = "Offline source.zip";
  const mark = {id: annotation, attachment: sha256, page: 1, kind: "page-note", comment: "Bring this observation along"};
  const archive = new yazl.ZipFile();
  archive.addBuffer(Buffer.from(JSON.stringify({version: 2, reference: {id: item, title, type: "book"}, annotations: [mark],
    files: [{sha256, size: pdf.length, name: "Evidence.pdf", contentType: "application/pdf"}]})), "reference.json");
  archive.addBuffer(pdf, "files/" + sha256);
  archive.end();
  const zip = await buffer(archive.outputStream);
  const zipPath = join(profile, name);
  await writeFile(zipPath, zip);
  let attempts = 0, key, committed;
  async function restart() {
    await context?.close();
    context = await chromium.launchPersistentContext(profile);
    const page = context.pages()[0];
    page.setDefaultTimeout(7000);
    await page.route(base + "/reference-packages", async route => {
      attempts++;
      assert.equal(attempts, 1);
      key = route.request().headers()["idempotency-key"];
      assert.deepEqual(route.request().postDataBuffer(), zip);
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      committed = await response.json();
      await route.abort("connectionreset");
    });
    return page;
  }
  async function connect(page, credential) {
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(credential);
    await page.getByRole("button", {name: "Open library"}).click();
    await page.getByRole("heading", {name: "Library", exact: true}).waitFor();
  }
  const pending = page => page.getByRole("region", {name: "Pending reference packages"});
  const first = await restart();
  await connect(first, owner);
  const peer = await context.newPage();
  await connect(peer, owner);
  await context.setOffline(true);
  await first.getByRole("button", {name: "Bibliography", exact: true}).click();
  const dialog = first.getByRole("dialog", {name: "Bibliography"});
  await dialog.getByLabel("Reference package ZIP").setInputFiles(zipPath);
  await dialog.getByRole("button", {name: "Import reference package"}).click();
  await dialog.getByText("Reference package queued for import.", {exact: true}).waitFor();
  await dialog.getByRole("button", {name: "Close", exact: true}).click();
  await pending(first).getByText(`${name} · Waiting to import`, {exact: true}).waitFor();
  await pending(peer).getByText(`${name} · Waiting to import`, {exact: true}).waitFor();
  const downloaded = first.waitForEvent("download");
  await pending(first).getByRole("button", {name: "Download queued ZIP"}).click();
  assert.deepEqual(await readFile(await (await downloaded).path()), zip);
  assert.equal(attempts, 0);
  await unlink(zipPath);

  const otherSession = await restart();
  const otherLookups = [];
  otherSession.on("request", request => {
    if (request.url().startsWith(base + "/receipts/")) otherLookups.push(request.url());
  });
  await connect(otherSession, other.token);
  await otherSession.getByRole("button", {name: "Bibliography", exact: true}).click();
  await otherSession.getByRole("dialog", {name: "Bibliography"}).getByRole("button", {name: "Close", exact: true}).click();
  assert.equal(await pending(otherSession).count(), 0);
  assert.deepEqual(otherLookups, []);
  assert.equal(attempts, 0);

  const resumed = await restart();
  await resumed.route(base + "/receipts/*", route => committed
    ? route.fulfill({status: 503, json: {error: "Gateway restarting"}}) : route.continue());
  const lookupFailed = resumed.waitForResponse(response => response.url() === base + "/receipts/" + key && response.status() === 503);
  await connect(resumed, owner);
  await lookupFailed;
  await pending(resumed).getByText(`${name} · Waiting to import`, {exact: true}).waitFor();
  assert.equal(attempts, 1);
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await db.receipt(key), committed);

  const final = await restart();
  const recovered = final.waitForResponse(response => response.url() === base + "/receipts/" + key && response.ok());
  await connect(final, owner);
  assert.deepEqual(await (await recovered).json(), committed);
  await final.getByText("Reference imported · 1 file added · 1 PDF annotation added", {exact: true}).waitFor();
  await pending(final).waitFor({state: "hidden"});
  await final.getByRole("button", {name: title, exact: true}).click();
  await final.getByRole("button", {name: "Read Evidence.pdf", exact: true}).click();
  await final.locator("#annotationList").getByText(mark.comment, {exact: true}).waitFor();
  assert.equal(attempts, 1);
  assert.equal((await db.get(item)).revision, 1);
});

test("importing a PDF opens a new reference and persists a shared desktop upload across a restart", {timeout: 30000}, async t => {
  const [scope, token, draftKey] = Array.from({length: 3}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-pdf-import-browser-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token, files, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const buffer = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const route = `**/v1/libraries/${scope}/pdf-imports/**`;
  async function choose(page, name) {
    await page.getByRole("button", {name: "Import PDF", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "Import PDF", exact: true});
    await dialog.getByLabel("PDF to import").setInputFiles({name, mimeType: "application/pdf", buffer});
    return dialog;
  }
  const requestOf = route => ({path: new URL(route.request().url()).pathname, key: route.request().headers()["idempotency-key"]});
  const web = await browser.newPage();
  web.setDefaultTimeout(7000);
  const onlineRequests = [];
  await web.route(route, async request => {
    onlineRequests.push(requestOf(request));
    if (onlineRequests.length > 1) return request.continue();
    const committed = await request.fetch();
    assert.equal(committed.status(), 201);
    await request.fulfill({status: 503, json: {error: "Upload response lost. Try again."}});
  });
  await web.goto(origin);
  await web.getByLabel("Library ID").fill(scope);
  await web.getByLabel("Access token").fill(token);
  await web.getByRole("button", {name: "Open library"}).click();
  const online = await choose(web, "Résumé guide.pdf");
  await online.getByRole("button", {name: "Create reference"}).click();
  await online.getByText("Upload response lost. Try again.").waitFor();
  assert.equal((await db.list(null, "")).items.length, 1);
  await online.getByRole("button", {name: "Create reference"}).click();
  await online.waitFor({state: "hidden"});
  await web.getByRole("button", {name: "Read Résumé guide.pdf", exact: true}).waitFor();
  assert.deepEqual(onlineRequests, [onlineRequests[0], onlineRequests[0]]);
  assert.equal((await db.list(null, "")).items.length, 1);
  await web.getByLabel("Search in").selectOption("pdf");
  await web.getByLabel("Search PDF text").fill("Alice was beginning");
  await web.getByRole("button", {name: "Résumé guide · page 2", exact: true}).waitFor();
  await web.close();

  const desktop = await browser.newPage();
  desktop.setDefaultTimeout(7000);
  await desktop.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token, origin, draftKey});
  let offline = true;
  const desktopRequests = [];
  await desktop.route(route, request => {
    desktopRequests.push(requestOf(request));
    if (offline) return request.fulfill({status: 503, json: {error: "Gateway unavailable"}});
    return request.continue();
  });
  await desktop.goto(origin);
  const queued = await choose(desktop, "Guide from desktop.pdf");
  const held = desktop.waitForResponse(response => response.url().includes("/pdf-imports/") && response.status() === 503);
  await queued.getByRole("button", {name: "Create reference"}).click();
  await held;
  await queued.getByText("PDF saved on this device. Waiting to import.").waitFor();
  assert.equal((await db.list(null, "")).items.length, 1);
  const pending = desktop.getByRole("heading", {name: "Pending PDF uploads"});
  offline = false;
  await desktop.reload();
  await desktop.getByRole("button", {name: "Guide from desktop", exact: true}).click();
  await pending.waitFor({state: "hidden"});
  await desktop.getByRole("button", {name: "Read Guide from desktop.pdf", exact: true}).click();
  await desktop.getByRole("dialog", {name: "Guide from desktop.pdf", exact: true}).locator("#readerSheet").waitFor({state: "visible"});
  assert.ok(desktopRequests.length >= 2);
  assert.ok(desktopRequests.every(entry => entry.path === desktopRequests[0].path && entry.key === desktopRequests[0].key));
  assert.equal((await db.list(null, "")).items.length, 2);
});

test("queued PDF uploads honor gateway pacing after reconnecting and reloading", {timeout: 30000}, async t => {
  const [scope, token, item] = Array.from({length: 3}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-pdf-pacing-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const title = "Shared upload";
  await db.put(item, randomUUID(), 0, {type: "report", title});
  const server = api(db, scope, token, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token, origin});
  const start = Date.now();
  await page.clock.install({time: start});
  const url = `**/items/${item}/pdf/*`;
  const keys = [];
  await page.route(url, async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 2) return route.continue();
    const retryAfter = keys.length === 1 ? "20" : new Date(start + 36_000).toUTCString();
    await route.fulfill({status: 429, headers: {"retry-after": retryAfter}, json: {error: "Upload capacity is busy"}});
  });
  const rejected = () => page.waitForResponse(response => response.url().includes(`/items/${item}/pdf/`) && response.status() === 429);
  const pending = page.getByRole("heading", {name: "Pending PDF uploads"});
  const retry = page.getByRole("button", {name: "Retry PDF uploads"});
  await page.goto(origin);
  await page.getByRole("button", {name: title, exact: true}).click();
  await page.getByText("Connected", {exact: true}).waitFor();
  await page.getByLabel("PDF file").setInputFiles(fileURLToPath(new URL("../../test/tests/data/test.pdf", import.meta.url)));
  const first = rejected();
  await page.getByRole("button", {name: "Attach PDF", exact: true}).click();
  await (await first).finished();
  await pending.waitFor();
  await retry.click();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.clock.runFor(2000);
  await delay(100);
  assert.equal(keys.length, 1, "Retry and reconnect should respect the first deadline");
  await page.reload();
  await pending.waitFor();
  await retry.click();
  await delay(100);
  assert.equal(keys.length, 1, "The deadline should survive a reload");

  const second = rejected();
  await page.clock.fastForward(20_000);
  await (await second).finished();
  await retry.click();
  await page.clock.runFor(3000);
  await delay(100);
  assert.equal(keys.length, 2, "An HTTP-date Retry-After should also postpone uploads");
  await page.clock.fastForward(15_000);
  await pending.waitFor({state: "hidden"});
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  assert.match(keys[0], /^[0-9a-f-]{36}$/);
  const {revision, data} = await db.get(item);
  assert.equal(revision, 2);
  assert.deepEqual(data.attachments.map(pdf => pdf.name), ["test.pdf"]);
});

test("a remembered shared library recovers from a cold start during a gateway outage", {timeout: 30000}, async t => {
  const [scope, token, item, draftKey] = Array.from({length: 4}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-cold-start-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const title = "Remembered shared reference";
  await db.put(item, randomUUID(), 0, {type: "report", title});
  const server = api(db, scope, token, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token, origin, draftKey});
  await page.clock.install();
  let offline = false, rejectedReads = 0, sessionReads = 0;
  const keys = [];
  await page.route(`**/v1/libraries/${scope}/**`, route => {
    const request = route.request();
    const sessionRead = request.url().endsWith("/session");
    if (sessionRead) sessionReads++;
    if (request.method() === "PUT" && request.url().includes(`/items/${item}/pdf/`)) {
      keys.push(request.headers()["idempotency-key"]);
    }
    if (!offline) return route.continue();
    if (request.method() === "GET") rejectedReads++;
    return route.fulfill({status: 503, headers: sessionRead ? {"retry-after": "4"} : {}, json: {error: "Gateway unavailable"}});
  });
  const library = page.getByRole("heading", {name: "Library", exact: true});
  const pending = page.getByRole("heading", {name: "Pending PDF uploads"});
  await page.goto(origin);
  await page.getByRole("button", {name: title, exact: true}).click();
  await page.getByText("Connected", {exact: true}).waitFor();
  offline = true;
  const uploadRejected = page.waitForResponse(response => response.url().includes(`/items/${item}/pdf/`) && response.status() === 503);
  await page.getByLabel("PDF file").setInputFiles(fileURLToPath(new URL("../../test/tests/data/test.pdf", import.meta.url)));
  await page.getByRole("button", {name: "Attach PDF", exact: true}).click();
  await (await uploadRejected).finished();
  await pending.waitFor();
  assert.equal(await page.evaluate(key => caches.delete("metis-shared-metadata-" + key), draftKey), true);
  await page.reload();
  await pending.waitFor();
  await page.getByRole("button", {name: "Download queued PDF"}).waitFor();
  assert.equal(await library.isVisible(), false);
  assert.ok(rejectedReads > 0);
  assert.equal((await db.get(item)).revision, 1);

  const bootReads = sessionReads;
  offline = false;
  await page.clock.runFor(2000);
  assert.equal(sessionReads, bootReads);
  await page.clock.fastForward(4000);
  await library.waitFor();
  await pending.waitFor({state: "hidden"});
  const {revision, data} = await db.get(item);
  assert.equal(revision, 2);
  assert.deepEqual(data.attachments.map(pdf => pdf.name), ["test.pdf"]);
  assert.ok(keys.length >= 2);
  assert.deepEqual([...new Set(keys)], [keys[0]]);
});

test("a shared desktop reopens saved research and its moved PDF evidence offline", {timeout: 30000}, async t => {
  const [scope, owner, item, holder, job, draftKey] = Array.from({length: 6}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-offline-research-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, owner, files, null, null);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const title = "Field guide", question = "What does the guide cover?";
  const quote = "cite, and share your research sources.", claim = "The guide explains how to cite sources.";
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const base = `${origin}/v1/libraries/${scope}`;
  await db.put(item, randomUUID(), 0, {type: "report", title});
  assert.equal((await fetch(`${base}/items/${item}/pdf/${sha256}`, {method: "PUT", body: bytes,
    headers: {authorization: "Bearer " + owner, "idempotency-key": randomUUID(), "content-type": "application/pdf", "x-metis-filename": "Guide.pdf"}})).status, 201);
  const source = {itemId: item, sha256};
  await db.jobs.submit(job, {mode: "analyse", question, sources: [source]}, undefined,
    {provider: {url: new URL("http://127.0.0.1:1/chat"), model: "saved-fixture"}});
  const running = await db.jobs.claim();
  assert.equal(running.id, job);
  const evidence = {...source, page: 1, method: "pdf-text", quote, start: 0, end: quote.length};
  await db.jobs.finish(running, {model: "saved-fixture", findings: [{claim, evidence: [evidence]},
    {claim: "A second finding", evidence: [evidence]}]});
  const note = await db.annotations.saveResearchEvidence(await db.jobs.job(job), randomUUID(), {findingIndex: 0, evidenceIndex: 0},
    undefined, async () => {});
  await db.put(holder, randomUUID(), 0, {type: "report", title: "Reference holding the moved guide",
    attachments: [{sha256, name: "Guide.pdf", contentType: "application/pdf"}]});
  await db.patch(item, randomUUID(), 2, {attachments: []});

  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token: owner, origin, draftKey});
  let offline = false, denyJob = false;
  await page.route(`${base}/**`, route => {
    if (offline) return route.fulfill({status: 503, json: {error: "Gateway unavailable"}});
    if (denyJob && route.request().url() === `${base}/jobs/${job}`) {
      return route.fulfill({status: 403, json: {error: "Research job access removed"}});
    }
    return route.continue();
  });
  const workspace = page.getByRole("dialog", {name: "Research workspace", exact: true});
  const reader = page.getByRole("dialog", {name: "Guide.pdf", exact: true});
  const focused = reader.locator('#annotationList li[aria-current="true"]').getByText(claim, {exact: true});
  async function openHistory() {
    await page.getByRole("button", {name: "Research workspace", exact: true}).click();
    await workspace.getByRole("button", {name: question, exact: true}).click();
  }
  async function openSavedNote() {
    await workspace.getByRole("button", {name: "Open saved page note", exact: true}).click();
    await focused.waitFor();
    assert.equal(await reader.getByLabel("Page", {exact: true}).inputValue(), "1");
    assert.equal(await reader.locator("#readerEvidenceQuote").textContent(), quote);
  }
  async function openFinding() {
    await workspace.getByRole("button", {name: "Read Field guide, page 1", exact: true}).first().click();
    await reader.locator("#readerSheet").waitFor({state: "visible"});
    assert.equal(await reader.locator("#readerEvidenceQuote").textContent(), quote);
  }
  await page.goto(origin);
  await openHistory();
  await openFinding();
  await reader.getByRole("button", {name: "Keep Guide.pdf offline", exact: true}).click();
  await reader.getByRole("button", {name: "Remove offline copy of Guide.pdf", exact: true}).waitFor();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();
  await openSavedNote();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();
  await page.evaluate(async ({draftKey, item, holder, sha256}) => {
    const recent = await caches.open("metis-shared-metadata-" + draftKey);
    for (const path of [item, holder, item + "/link?attachment=" + sha256]) await recent.delete("/_offline/items/" + path);
  }, {draftKey, item, holder, sha256});

  offline = true;
  await page.reload();
  await page.getByText("Showing saved library data.", {exact: false}).waitFor();
  await openHistory();
  await workspace.getByText("Showing research saved on this device.", {exact: true}).waitFor();
  await workspace.getByText("A second finding", {exact: false}).waitFor();
  assert.equal(await workspace.getByRole("button", {name: "Save as page note", exact: true}).count(), 0);
  await openFinding();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();
  await openSavedNote();
  await reader.getByRole("button", {name: "Close reader", exact: true}).click();

  // Keep REST reads unavailable while a live deletion arrives and updates the saved result.
  await db.annotations.write(item, note.id, randomUUID(), {baseRevision: 1}, undefined, {remove: true});
  await workspace.getByRole("button", {name: "Page note was deleted", exact: true}).waitFor();
  await page.reload();
  await openHistory();
  await workspace.getByRole("button", {name: "Page note was deleted", exact: true}).waitFor();
  assert.equal(await workspace.getByRole("button", {name: "Open saved page note", exact: true}).count(), 0);

  offline = false;
  denyJob = true;
  await workspace.getByRole("button", {name: "Refresh", exact: true}).click();
  await workspace.getByText("Research job access removed", {exact: true}).waitFor();
  assert.equal(await workspace.locator("#researchJobDetails").isVisible(), false);
  offline = true;
  await page.reload();
  await openHistory();
  await workspace.getByText("Waiting for the library to reconnect…", {exact: true}).waitFor();
  assert.equal(await workspace.getByText(claim, {exact: false}).count(), 0);
});

test("saved annotation links and offline drafts survive edits and deletions from another editor", {timeout: 30000}, async t => {
  const [scope, owner, item, earlier, draftKey] = Array.from({length: 5}, randomUUID);
  const mark = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const files = await mkdtemp(join(tmpdir(), "metis-offline-links-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const title = "Saved document", comment = "Saved outline for this page";
  await db.put(item, randomUUID(), 0, {type: "book", title});
  await db.put(earlier, randomUUID(), 0, {type: "book", title: "An earlier reference"});
  const server = api(db, scope, owner, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = `${origin}/v1/libraries/${scope}`;
  const bytes = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const attachment = createHash("sha256").update(bytes).digest("hex");
  const uploaded = await fetch(`${base}/items/${item}/pdf/${attachment}`, {method: "PUT", body: bytes,
    headers: {authorization: "Bearer " + owner, "idempotency-key": randomUUID(), "content-type": "application/pdf", "x-metis-filename": "Saved.pdf"}});
  assert.equal(uploaded.status, 201);
  await db.annotations.write(item, mark, randomUUID(), {baseRevision: 0, attachment, page: 1, kind: "page-note", comment});
  for (let index = 0; index < 100; index++) {
    const id = "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
    await db.annotations.write(item, id, randomUUID(), {baseRevision: 0, attachment, page: 1, kind: "page-note", comment: "Earlier note " + index});
  }
  await db.markDuplicate(earlier, randomUUID(), {baseRevision: 1, target: item, targetRevision: (await db.get(item)).revision});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await context.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token: owner, origin, draftKey});
  let offline = false;
  await context.route(`${base}/**`, route => offline
    ? route.fulfill({status: 503, json: {error: "Gateway unavailable"}}) : route.continue());
  const oldLink = origin + "/#" + new URLSearchParams({library: scope, reference: earlier, attachment, page: 1, annotation: mark});
  const directLink = origin + "/#" + new URLSearchParams({library: scope, reference: item, attachment, page: 1, annotation: mark});
  const dialog = page.getByRole("dialog", {name: "Reference link", exact: true});
  const selected = page.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true});
  const closeReader = page.getByRole("button", {name: "Close reader", exact: true});
  async function openLink(link) {
    await page.getByRole("button", {name: "Open reference link", exact: true}).click();
    await dialog.getByLabel("Link").fill(link);
    await dialog.getByRole("button", {name: "Open in this library"}).click();
  }
  await page.goto(origin);
  await page.getByRole("button", {name: title, exact: true}).click();
  await page.getByRole("button", {name: "Keep Saved.pdf offline", exact: true}).click();
  await page.getByRole("button", {name: "Remove offline copy of Saved.pdf", exact: true}).waitFor();
  await page.getByRole("button", {name: "Read Saved.pdf", exact: true}).click();
  await page.getByRole("button", {name: "Load more annotations", exact: true}).click();
  await page.locator("#annotationList").getByText(comment, {exact: true}).waitFor();
  const viewer = page.getByRole("dialog", {name: "Saved.pdf", exact: true});
  await viewer.getByRole("button", {name: "Remove offline copy of Saved.pdf", exact: true}).click();
  await viewer.getByRole("button", {name: "Keep Saved.pdf offline", exact: true}).waitFor();
  await closeReader.click();
  await page.getByRole("button", {name: "Keep Saved.pdf offline", exact: true}).click();
  await page.getByRole("button", {name: "Remove offline copy of Saved.pdf", exact: true}).waitFor();
  const publisher = "Updated by the research team";
  await db.patch(item, randomUUID(), (await db.get(item)).revision, {publisher});
  await page.waitForFunction(expected => document.querySelector('[data-field="publisher"]').value === expected, publisher);

  offline = true;
  await page.reload();
  await page.getByText("Showing saved library data.", {exact: false}).waitFor();
  const pdfLink = new URL(directLink);
  const pdfFields = new URLSearchParams(pdfLink.hash.slice(1));
  pdfFields.delete("annotation");
  pdfLink.hash = pdfFields.toString();
  await openLink(pdfLink.href);
  await page.locator("#readerSheet").waitFor({state: "visible"});
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "1");
  await closeReader.click();
  await openLink(directLink);
  await selected.waitFor();
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "1");
  await closeReader.click();
  assert.equal(await page.locator('[data-field="publisher"]').inputValue(), publisher);

  offline = false;
  await openLink(oldLink);
  await selected.waitFor();
  await closeReader.click();
  offline = true;
  await page.reload();
  await openLink(oldLink);
  await selected.waitFor();

  const focusedRow = page.locator("#annotationList [aria-current='true']");
  async function queueComment(text) {
    await focusedRow.getByRole("button", {name: "Edit comment", exact: true}).click();
    await page.getByLabel("Comment", {exact: true}).fill(text);
    await page.getByRole("button", {name: "Save annotation", exact: true}).click();
    await focusedRow.getByText("Annotation pending sync.", {exact: true}).waitFor();
  }
  async function reconnect() {
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
  }
  const mirror = await context.newPage();
  mirror.setDefaultTimeout(5000);
  await mirror.goto(origin);
  await mirror.getByRole("button", {name: title, exact: true}).click();
  await mirror.getByRole("button", {name: "Read Saved.pdf", exact: true}).click();
  await mirror.locator("#readerSheet").waitFor({state: "visible"});
  await queueComment("My first offline correction");
  const mirrored = mirror.locator("#annotationList").getByText("My first offline correction", {exact: true});
  await mirrored.waitFor();
  const remoteComment = "Correction saved by another editor";
  await db.annotations.write(item, mark, randomUUID(), {baseRevision: 1, attachment, page: 1, kind: "page-note", comment: remoteComment});
  await reconnect();
  await focusedRow.getByText("Server comment: " + remoteComment, {exact: true}).waitFor();
  assert.equal((await db.annotations.list(item, {attachment, page: 1, focus: mark})).focusedAnnotation.comment, remoteComment);
  await focusedRow.getByRole("button", {name: "Keep server version", exact: true}).click();
  await focusedRow.getByText(remoteComment, {exact: true}).waitFor();
  await mirrored.waitFor({state: "hidden"});
  await mirror.close();

  offline = true;
  const recoveredComment = "My comment from before the deletion";
  await queueComment(recoveredComment);
  await db.annotations.write(item, mark, randomUUID(), {baseRevision: 2}, undefined, {remove: true});
  const rejected = page.waitForResponse(response => response.url().endsWith(`/annotations/${mark}`) && response.status() === 409);
  await reconnect();
  assert.deepEqual((await (await rejected).json()).details?.deleted, {id: mark, item, attachment, page: 1, revision: 3});
  await focusedRow.getByText("Another editor deleted this annotation.", {exact: true}).waitFor();
  await focusedRow.getByText(recoveredComment, {exact: true}).waitFor();
  await closeReader.click();
  await page.reload();
  const pending = page.getByRole("heading", {name: "Pending PDF annotations", exact: true});
  await pending.waitFor();
  await page.getByRole("button", {name: "Open annotated page", exact: true}).click();
  const recoveryRow = page.locator("#annotationList li").filter({has: page.getByText(recoveredComment, {exact: true})});
  await recoveryRow.getByText("Another editor deleted this annotation.", {exact: true}).waitFor();
  const replacement = page.waitForResponse(response => response.url().includes(`/items/${item}/annotations/`) &&
    response.request().method() === "PUT" && response.status() === 200);
  await recoveryRow.getByRole("button", {name: "Save as new annotation", exact: true}).click();
  const {id: recoveredId} = await (await replacement).json();
  assert.notEqual(recoveredId, mark);
  const saved = await db.annotations.list(item, {attachment, page: 1, focus: recoveredId});
  assert.equal(saved.focusedAnnotation.comment, recoveredComment);
  assert.equal(saved.focusedAnnotation.revision, 1);
  assert.equal((await db.annotations.list(item, {attachment, page: 1, focus: mark})).focusedAnnotation, null);
  await pending.waitFor({state: "hidden"});

  // Another editor can complete an offline deletion before its original request is replayed.
  const firstNote = "00000000-0000-4000-8000-000000000000";
  const firstRow = page.locator("#annotationList li").filter({has: page.getByText("Earlier note 0", {exact: true})});
  offline = true;
  page.once("dialog", confirmation => confirmation.accept());
  await firstRow.getByRole("button", {name: "Delete annotation", exact: true}).click();
  await firstRow.getByText("Deletion pending.", {exact: true}).waitFor();
  await db.annotations.write(item, firstNote, randomUUID(), {baseRevision: 1}, undefined, {remove: true});
  const deleted = page.waitForResponse(response => response.url().endsWith(`/annotations/${firstNote}`) && response.status() === 409);
  await reconnect();
  await deleted;
  await pending.waitFor({state: "hidden"});
  await firstRow.waitFor({state: "hidden"});
  await closeReader.click();

  const unavailable = dialog.getByText("The linked annotation is unavailable in this library", {exact: true});
  offline = false;
  await openLink(oldLink);
  await unavailable.waitFor();
  await dialog.getByRole("button", {name: "Close", exact: true}).click();
  offline = true;
  await openLink(directLink);
  await unavailable.waitFor();
  assert.equal(await page.locator("#readerDialog").isVisible(), false);
});

test("the desktop reader keeps a transferred annotation available offline after its PDF moves to another reference", {timeout: 30000}, async t => {
  const [sourceScope, scope, owner, sourceItem, retained, pdfHolder, neighbor, draftKey] = Array.from({length: 8}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-offline-transfer-"));
  const source = await openLibrary(process.env.DATABASE_URL, sourceScope);
  const target = await openLibrary(process.env.DATABASE_URL, scope);
  const contexts = new Map([[sourceScope, source], [scope, target]].map(([id, library]) =>
    [id, libraryContext(library, id, tokenDigest(owner), root)]));
  const server = apiServer(id => contexts.get(id), {ready: async () => true, provider: null, discover: null});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await Promise.all([source.close(), target.close()]);
    await rm(root, {recursive: true, force: true});
  });

  const metadata = {type: "book", DOI: "10.5555/shared-offline"};
  await source.put(sourceItem, randomUUID(), 0, {...metadata, title: "Published PDF",
    zotero: {origin: randomUUID(), library: 1, key: "MOVEPDF1"}});
  await target.put(retained, randomUUID(), 0, {...metadata, title: "Receiving reference"});
  await target.put(pdfHolder, randomUUID(), 0, {type: "book", title: "Reference holding the moved PDF"});
  const bytes = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const attachment = createHash("sha256").update(bytes).digest("hex");
  async function attach(scope, item) {
    const {library, blobs} = contexts.get(scope);
    await blobs.put(attachment, Readable.from([bytes]), (publish, size) =>
      library.attachPdf(item, randomUUID(), {sha256: attachment, size, name: "Shared.pdf"}, undefined, publish));
  }
  await attach(sourceScope, sourceItem);
  const comment = "The transferred annotation on page two";
  const quote = "Alice was beginning";
  const blobs = contexts.get(sourceScope).blobs;
  const {pages: [evidencePage]} = await extractPdf(blobs, attachment, AbortSignal.timeout(10000), ocrSettings(), {from: 2, to: 2});
  const start = evidencePage.text.indexOf(quote);
  assert.ok(start >= 0, "The published PDF must contain the quoted passage");
  const evidence = {itemId: sourceItem, sha256: attachment, page: 2, method: evidencePage.method,
    quote, start, end: start + quote.length};
  const {id: annotation} = await source.annotations.saveResearchEvidence({id: randomUUID(), state: "succeeded", input: {sources: [evidence]},
    result: {model: "transfer-fixture", findings: [{claim: comment, evidence: [evidence]}]}},
  randomUUID(), {findingIndex: 0, evidenceIndex: 0}, undefined, blobs.describe);
  await source.annotations.write(sourceItem, neighbor, randomUUID(), {baseRevision: 0,
    attachment, page: 2, kind: "page-note", comment: "Another note on page two"});
  const original = await source.get(sourceItem);
  await source.patch(sourceItem, randomUUID(), original.revision, {attachments: original.data.attachments.map(file =>
    ({...file, key: "MOVEFILE", annotations: [{id: annotation, key: "MOVEMARK"}]}))});

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}/v1/libraries/${scope}`;
  const authorization = "Bearer " + owner;
  const pkg = await fetch(`${origin}/v1/libraries/${sourceScope}/items/${sourceItem}/package?annotations=true`, {headers: {authorization}});
  assert.equal(pkg.status, 200);
  const imported = await fetch(`${base}/reference-packages`, {method: "POST", body: await pkg.arrayBuffer(),
    headers: {authorization, "content-type": "application/zip", "idempotency-key": randomUUID()}});
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).id, retained);
  await attach(scope, pdfHolder);
  await target.patch(retained, randomUUID(), 2, {attachments: []});
  assert.deepEqual(await target.resolveReferenceLink(sourceItem, attachment, annotation),
    {id: retained, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: annotation, page: 2}, attachmentItem: pdfHolder});

  const context = await browser.newContext();
  await context.addInitScript(credentials => {
    window.metisDesktop = {session: async () => credentials, takeReferenceLink: async () => null, onReferenceLink() {}};
  }, {library: scope, token: owner, origin, draftKey});
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let offline = false;
  await context.route(`${base}/**`, route => offline
    ? route.fulfill({status: 503, json: {error: "Gateway unavailable"}}) : route.continue());
  const cacheModule = `${origin}/__test/hosted-cache.mjs`;
  const cacheSource = await readFile(new URL("./hosted-cache.mjs", import.meta.url), "utf8");
  await context.route(cacheModule, route => route.fulfill({body: cacheSource, contentType: "text/javascript"}));
  const originalLink = origin + "/#" + new URLSearchParams({library: sourceScope, reference: sourceItem, attachment, page: 2, annotation});
  const zoteroLink = "zotero://open-pdf/library/items/MOVEFILE?page=2&annotation=MOVEMARK";
  const neighborLink = origin + "/#" + new URLSearchParams({library: sourceScope, reference: sourceItem, attachment, page: 2, annotation: neighbor});
  const form = page.getByRole("dialog", {name: "Reference link", exact: true});
  const reader = page.getByRole("dialog", {name: "Shared.pdf", exact: true});
  const focused = reader.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true});
  async function openLink(link = originalLink) {
    await page.getByRole("button", {name: "Open reference link", exact: true}).click();
    await form.getByLabel("Link").fill(link);
    await form.getByRole("button", {name: "Open in this library"}).click();
  }
  async function evictRecentViews() {
    const result = await page.evaluate(async ({module, draftKey, attachment, annotation, retained, pdfHolder}) => {
      const {hostedCache} = await import(module);
      const store = hostedCache(draftKey);
      const recent = await caches.open("metis-shared-metadata-" + draftKey);
      const keep = [];
      for (const request of await recent.keys()) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/^\/_offline/, "");
        if (url.searchParams.get("q")?.startsWith("other-reference-")) continue;
        if (["/session", "/research/capabilities", "/collections", "/items"].includes(path)) {
          const value = await recent.match(request);
          keep.push([path + url.search, await value.json()]);
        }
      }
      for (let index = 100; index < 120; index++) {
        await store.save(`/items/${retained}/annotations?attachment=${attachment}&page=${index}`, {annotations: [], next: null});
      }
      for (let index = 0; index < 256; index++) await store.save(`/items?q=other-reference-${index}`, {items: []});
      for (const [path, value] of keep) await store.save(path, value);
      const paths = (await recent.keys()).map(request => new URL(request.url).pathname);
      return [`/_offline/annotation-links/${attachment}/${annotation}`, `/_offline/items/${retained}`, `/_offline/items/${pdfHolder}`]
        .every(path => !paths.includes(path));
    }, {module: cacheModule, draftKey, attachment, annotation, retained, pdfHolder});
    assert.equal(result, true);
  }
  await page.goto(origin);
  await openLink(zoteroLink);
  await focused.waitFor();
  const evidenceHighlight = reader.locator("#readerEvidenceMarks span").first();
  await evidenceHighlight.waitFor();
  assert.equal(await reader.locator("#readerEvidenceQuote").textContent(), quote);
  assert.equal(await reader.getByRole("button", {name: "Add page note"}).isVisible(), false);
  const keep = reader.getByRole("button", {name: "Keep Shared.pdf offline", exact: true});
  const remove = reader.getByRole("button", {name: "Remove offline copy of Shared.pdf", exact: true});
  const corrupted = Buffer.from(bytes);
  corrupted[corrupted.length - 1] ^= 1;
  const blob = `${base}/blobs/${attachment}`;
  const corruptDownload = route => route.request().method() === "GET" && !route.request().headers().range
    ? route.fulfill({body: corrupted, headers: {"content-type": "application/pdf", "content-length": String(corrupted.length)}})
    : route.fallback();
  await context.route(blob, corruptDownload);
  await keep.click();
  await reader.getByText("The shared PDF did not match its saved digest.", {exact: true}).waitFor();
  await context.unroute(blob, corruptDownload);
  await keep.click();
  await remove.waitFor();
  await reader.getByRole("button", {name: "Close reader"}).click();

  // A second view can finish fetching an older snapshot after this one processes the change feed.
  const delayedPage = await context.newPage();
  delayedPage.setDefaultTimeout(5000);
  await delayedPage.routeWebSocket(url => url.pathname.endsWith("/events"), () => {});
  const oldRead = Promise.withResolvers(), finishRead = Promise.withResolvers();
  await delayedPage.route(`${base}/items/${retained}`, async route => {
    const response = await route.fetch();
    oldRead.resolve(await response.json());
    await finishRead.promise;
    await route.fulfill({response});
  }, {times: 1});
  const publisher = "Metadata saved by a collaborator";
  try {
    await delayedPage.goto(origin);
    const {data: {title}} = await target.get(retained);
    await delayedPage.getByRole("button", {name: title, exact: true}).click();
    const earlier = await oldRead.promise;
    await target.patch(retained, randomUUID(), earlier.revision, {publisher});
    await page.waitForFunction(expected => document.querySelector('[data-field="publisher"]').value === expected, publisher);
    await evictRecentViews();
  } finally { finishRead.resolve(); }
  await delayedPage.getByLabel("Title", {exact: true}).waitFor();
  assert.equal(await delayedPage.locator('[data-field="publisher"]').inputValue(), publisher);
  await delayedPage.close();

  offline = true;
  await page.reload();
  await page.getByText("Showing saved library data.", {exact: false}).waitFor();
  await openLink();
  await focused.waitFor();
  assert.equal(await reader.getByLabel("Page", {exact: true}).inputValue(), "2");
  await evidenceHighlight.waitFor();
  assert.equal(await reader.locator("#readerEvidenceQuote").textContent(), quote);
  await remove.click();
  await keep.waitFor();
  await reader.getByRole("button", {name: "Close reader"}).click();
  assert.equal(await page.locator('[data-field="publisher"]').inputValue(), publisher);
  await openLink();
  await form.getByText("This link is unavailable offline.", {exact: true}).waitFor();
  assert.equal(await reader.isVisible(), false);
  await form.getByRole("button", {name: "Close", exact: true}).click();

  offline = false;
  await openLink();
  await focused.waitFor();
  await keep.click();
  await remove.waitFor();
  await reader.getByRole("button", {name: "Close reader"}).click();
  await page.evaluate(annotation => {
    window.addEventListener("metis-annotation-changes", ({detail}) => {
      if (detail.some(change => change.id === annotation && change.deleted)) window.metisSawDeletion = true;
    });
  }, annotation);
  const linkPath = url => url.pathname === `/v1/libraries/${scope}/items/${sourceItem}/link`;
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  const delayLink = async route => {
    try {
      const response = await route.fetch();
      captured.resolve(await response.json());
      await release.promise;
      await route.fulfill({response});
    } catch (error) { captured.reject(error); throw error; }
  };
  await context.route(linkPath, delayLink, {times: 1});
  try {
    await openLink();
    const liveResponse = await captured.promise;
    assert.equal(liveResponse.annotation.id, annotation);
    await target.annotations.write(retained, annotation, randomUUID(), {baseRevision: 1}, undefined, {remove: true});
    await page.waitForFunction(() => window.metisSawDeletion);
    offline = true;
    await evictRecentViews();
    const saved = await page.evaluate(async ({module, draftKey, attachment, annotation, retained}) => {
      const {hostedCache} = await import(module);
      const store = hostedCache(draftKey);
      const params = new URLSearchParams({attachment, page: 2, focus: annotation});
      return {
        link: await store.load(`/annotation-links/${attachment}/${annotation}`),
        page: await store.load(`/items/${retained}/annotations?${params}`)
      };
    }, {module: cacheModule, draftKey, attachment, annotation, retained});
    assert.equal(saved.link.error, "The linked annotation is unavailable in this library");
    assert.equal(saved.page.focusedAnnotation, null);
    assert.deepEqual(saved.page.annotations.map(mark => mark.id), [neighbor]);
  } finally { release.resolve(); }
  const missing = form.getByText("The linked annotation is unavailable in this library", {exact: true});
  await missing.waitFor();
  assert.equal(await reader.isVisible(), false);
  await page.reload();
  await openLink();
  await missing.waitFor();
  assert.equal(await reader.isVisible(), false);
  await form.getByRole("button", {name: "Close", exact: true}).click();

  offline = false;
  await openLink(neighborLink);
  await reader.locator("#annotationList [aria-current='true']").getByText("Another note on page two", {exact: true}).waitFor();
  await reader.getByRole("button", {name: "Close reader"}).click();
  await evictRecentViews();
  const eventCache = "metis-shared-events-" + draftKey;
  async function waitForSavedCursor(cursor) {
    await page.waitForFunction(async ({eventCache, cursor}) => {
      if (!await caches.has(eventCache)) return false;
      const saved = await (await caches.open(eventCache)).match("/_offline/changes/head");
      return await saved?.text() === cursor;
    }, {eventCache, cursor});
  }
  const resumeAt = await target.changeCursor();
  await waitForSavedCursor(resumeAt);
  await page.goto("about:blank");
  for (let index = 0; index < 105; index++) {
    await target.put(randomUUID(), randomUUID(), 0, {type: "book", title: `Received during downtime ${index}`});
  }
  const deletion = await target.annotations.write(retained, neighbor, randomUUID(), {baseRevision: 1}, undefined, {remove: true});
  await page.addInitScript(annotation => {
    window.addEventListener("metis-annotation-changes", ({detail}) => {
      if (detail.some(change => change.id === annotation && change.deleted)) window.metisReplayedDeletion = true;
    });
    window.metisRequestedCursors = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (payload) {
      if (new URL(this.url).pathname.endsWith("/events")) {
        const message = JSON.parse(payload);
        if (message.type === "auth") window.metisRequestedCursors.push(message.after);
      }
      return originalSend.call(this, payload);
    };
  }, neighbor);
  await page.goto(origin);
  await page.waitForFunction(() => window.metisReplayedDeletion);
  assert.deepEqual(await page.evaluate(() => window.metisRequestedCursors), [resumeAt]);
  await waitForSavedCursor(deletion.cursor);
  offline = true;
  await openLink(neighborLink);
  await missing.waitFor();
  assert.equal(await reader.isVisible(), false);
  await form.getByRole("button", {name: "Close", exact: true}).click();

  offline = false;
  const ahead = String(BigInt(deletion.cursor) + 1n);
  await page.evaluate(async ({eventCache, ahead}) => {
    await (await caches.open(eventCache)).put("/_offline/changes/head", new Response(ahead));
  }, {eventCache, ahead});
  await waitForSavedCursor(ahead);
  await page.reload();
  await page.waitForFunction(() => window.metisReplayedDeletion);
  await waitForSavedCursor(deletion.cursor);
  assert.deepEqual(await page.evaluate(() => window.metisRequestedCursors), [ahead, "0"]);
  await context.route(linkPath,
    route => route.fulfill({status: 401, json: {error: "Shared library access ended"}}));
  await openLink();
  await form.getByText("Shared library access ended", {exact: true}).waitFor();
  assert.deepEqual(await page.evaluate(async ({draftKey, attachment}) => {
    const names = await caches.keys();
    return names.filter(name => ["metis-shared-metadata-" + draftKey, "metis-shared-files-" + draftKey,
      "metis-shared-events-" + draftKey, "metis-shared-pdf-views-" + draftKey + "-" + attachment].includes(name));
  }, {draftKey, attachment}), []);
});

test("desktop links resume after a transient lookup failure and yield to a newer selection", {timeout: 30000}, async t => {
  const [scope, token, first, linked, draftKey] = Array.from({length: 5}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-deferred-link-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  await db.put(first, randomUUID(), 0, {type: "book", title: "Current selection"});
  await db.put(linked, randomUUID(), 0, {type: "book", title: "Linked document"});
  const server = api(db, scope, token, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const path = `/v1/libraries/${scope}/items/${linked}`;
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const attachment = createHash("sha256").update(pdf).digest("hex");
  const uploaded = await fetch(origin + path + "/pdf/" + attachment, {method: "PUT", body: pdf,
    headers: {authorization: "Bearer " + token, "content-type": "application/pdf", "idempotency-key": randomUUID(),
      "x-metis-filename": "Linked.pdf"}});
  assert.equal(uploaded.status, 201);
  await uploaded.body.cancel();
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  await page.addInitScript(credentials => {
    let pending;
    window.metisDesktop = {session: async () => credentials, async takeReferenceLink() {
      const link = pending;
      pending = undefined;
      return link;
    }, onReferenceLink(callback) { window.openExternalReference = link => { pending = link; callback(); }; }};
  }, {library: scope, token, origin, draftKey});
  let unavailable = true, attempts = 0;
  await page.route(url => url.pathname === path + "/link", route => {
    attempts++;
    return unavailable ? route.fulfill({status: 503, headers: {"retry-after": "12"}, json: {error: "Gateway unavailable"}}) : route.continue();
  });
  await page.goto(origin);
  const current = page.getByRole("button", {name: "Current selection", exact: true});
  const reader = page.getByRole("dialog", {name: "Linked.pdf", exact: true});
  const retryPending = page.getByText("The link will open when the shared library is reachable.", {exact: true});
  await current.click();
  async function sendLink(status, annotation) {
    const response = page.waitForResponse(response => response.url().includes(path + "/link") && response.status() === status);
    await page.evaluate(link => window.openExternalReference(link), {origin, library: scope, reference: linked, attachment, page: 2, annotation});
    await (await response).finished();
  }

  await sendLink(503);
  await retryPending.waitFor();
  unavailable = false;
  await page.clock.runFor(10_000);
  assert.equal(attempts, 1);
  assert.equal(await reader.isVisible(), false);
  await page.clock.runFor(7000);
  await reader.locator("#readerSheet").waitFor({state: "visible"});
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "2");
  await page.getByRole("button", {name: "Close reader", exact: true}).click();

  unavailable = true;
  await sendLink(503);
  await retryPending.waitFor();
  await current.click();
  await page.getByRole("heading", {name: "Current selection", exact: true}).waitFor();
  unavailable = false;
  await page.clock.runFor(18_000);
  assert.equal(attempts, 3);
  assert.equal(await reader.isVisible(), false);

  await sendLink(404, randomUUID());
  await page.getByText("The linked annotation is unavailable in this library", {exact: true}).waitFor();
  await page.clock.runFor(18_000);
  assert.equal(attempts, 4);
  assert.equal(await reader.isVisible(), false);
});

test("the PDF reader retries interrupted ranges and keeps the linked page and annotation", {timeout: 30000}, async t => {
  const [scope, token, item, annotation] = Array.from({length: 4}, randomUUID);
  const files = await mkdtemp(join(tmpdir(), "metis-pdf-range-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token, files);
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  await db.put(item, randomUUID(), 0, {type: "report", title: "Ranged PDF"});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = `${origin}/v1/libraries/${scope}`;
  const bytes = rangedPdf();
  const attachment = createHash("sha256").update(bytes).digest("hex");
  const uploaded = await fetch(`${base}/items/${item}/pdf/${attachment}`, {method: "PUT", body: bytes,
    headers: {authorization: "Bearer " + token, "idempotency-key": randomUUID(), "content-type": "application/pdf",
      "x-metis-filename": "Ranged.pdf"}});
  assert.equal(uploaded.status, 201);
  await db.annotations.write(item, annotation, randomUUID(), {baseRevision: 0, attachment, page: 2,
    kind: "page-note", comment: "Linked note on page two"});
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const blob = `${base}/blobs/${attachment}`;
  const headerRange = "bytes=0-131071";
  let mode = "recover";
  await page.route(blob, async route => {
    const headers = route.request().headers();
    const range = headers.range;
    const first = requests.length === 0;
    const pageFault = range === secondPageRange && !requests.some(request => request.range === secondPageRange);
    requests.push({range, authorization: headers.authorization, validator: headers["if-range"], at: performance.now()});
    if (mode === "wait" || (mode === "recover" && first)) {
      return route.fulfill({status: 503, headers: {"retry-after": mode === "wait" ? "2" : "1"}});
    }
    if (mode === "forbidden") return route.fulfill({status: 403});
    if (mode === "invalid" && range === secondPageRange) {
      return route.fulfill({status: 206, headers: {"content-range": "bytes 131073-262143/" + bytes.length}});
    }
    if (mode === "whole") return route.continue({headers: {...headers, range: undefined}});
    if (mode === "recover" && pageFault) return route.abort("connectionreset");
    return route.continue();
  });
  await page.goto(origin);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "Ranged PDF", exact: true}).waitFor();
  const link = origin + "/#" + new URLSearchParams({library: scope, reference: item, attachment, page: 2, annotation});
  async function openLink() {
    await page.getByRole("button", {name: "Open reference link", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "Reference link", exact: true});
    await dialog.getByLabel("Link").fill(link);
    await dialog.getByRole("button", {name: "Open in this library"}).click();
  }
  const close = page.getByRole("button", {name: "Close reader", exact: true});
  await openLink();
  await page.locator("#readerText").getByText("Second page", {exact: true}).waitFor({timeout: 10000});
  await page.locator("#annotationList [aria-current='true']").getByText("Linked note on page two", {exact: true}).waitFor();
  assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "2");
  const headerRequests = requests.filter(request => request.range === headerRange);
  assert.equal(headerRequests.length, 2);
  assert.ok(headerRequests[1].at - headerRequests[0].at >= 950, "the server's Retry-After is honored");
  assert.equal(requests.filter(request => request.range === secondPageRange).length, 2);
  assert.ok(requests.every(request => request.authorization === "Bearer " + token && request.validator === '"' + attachment + '"'));
  await close.click();

  mode = "wait";
  const beforeClose = requests.length;
  await openLink();
  await page.getByText("Waiting for the PDF connection…", {exact: true}).waitFor();
  await close.click();
  await delay(2200);
  assert.equal(requests.length, beforeClose + 1);

  mode = "forbidden";
  await openLink();
  await page.getByText("Access to this PDF was denied.", {exact: true}).waitFor();
  assert.equal(requests.length, beforeClose + 2);
  await close.click();

  mode = "invalid";
  const beforeInvalid = requests.length;
  await openLink();
  await page.getByText("The PDF server returned an invalid byte range.", {exact: true}).waitFor();
  assert.equal(requests.slice(beforeInvalid).filter(request => request.range === secondPageRange).length, 1);
  assert.equal(await page.getByLabel("Page", {exact: true}).isDisabled(), true);
  await close.click();

  mode = "whole";
  const beforeWhole = requests.length;
  await openLink();
  await page.locator("#readerText").getByText("Second page", {exact: true}).waitFor();
  assert.deepEqual(requests.slice(beforeWhole).map(request => request.range), [headerRange]);
  await close.click();
  assert.deepEqual(errors, []);
});

test("read an uploaded PDF, highlight selected text and recover annotations after reopening", {timeout: 30000}, async t => {
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const files = await mkdtemp(join(tmpdir(), "metis-browser-pdf-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  await db.put(id, randomUUID(), 0, {type: "report", title: "PDF reader reference"});
  const server = api(db, scope, token, files);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  t.after(async () => {
    await browser.close(); await server.shutdown(); await db.close(); await rm(files, {recursive: true, force: true});
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", {name: "Open library"}).click();
  await page.getByRole("button", {name: "PDF reader reference", exact: true}).click();
  const fixture = new URL("../../test/tests/data/test.pdf", import.meta.url);
  await page.getByLabel("PDF file").waitFor({state: "visible"});
  await page.getByLabel("PDF file").setInputFiles(fileURLToPath(fixture));
  await page.getByRole("button", {name: "Attach PDF", exact: true}).click();
  await page.getByRole("button", {name: "Read test.pdf", exact: true}).click();
  await page.locator("#readerSheet").waitFor({state: "visible"});
  assert.ok(await page.locator("#readerCanvas").evaluate(canvas => canvas.width > 100 && canvas.height > 100));
  await page.getByRole("button", {name: "Add page note"}).click();
  await page.getByLabel("Comment", {exact: true}).fill("Review this paper");
  await page.getByRole("button", {name: "Save annotation"}).click();
  await page.getByText("Review this paper", {exact: true}).waitFor();
  await page.locator("#readerText span").first().evaluate(span => {
    const selection = getSelection();
    const range = document.createRange();
    range.selectNodeContents(span);
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", {name: "Highlight selection"}).click();
  await page.getByRole("button", {name: "Save annotation"}).click();
  await page.locator("#readerHighlights span").first().waitFor();
  await page.getByRole("button", {name: "Close reader"}).click();
  await page.getByRole("button", {name: "Read test.pdf", exact: true}).click();
  await page.getByText("Review this paper", {exact: true}).waitFor();
  await page.locator("#readerHighlights span").first().waitFor();
  const attachment = (await db.get(id)).data.attachments[0].sha256;
  const {annotations} = await db.annotations.list(id, {page: 1, attachment});
  assert.equal(annotations.length, 2);
  assert.ok(annotations.find(entry => entry.kind === "highlight").quote.length > 0);
  await page.getByRole("button", {name: "Close reader"}).click();
  await page.getByLabel("Search in").selectOption("pdf");
  await page.getByLabel("Search PDF text").fill("research sources");
  await page.getByRole("button", {name: "PDF reader reference · page 1", exact: true}).click();
  await page.getByText("Review this paper", {exact: true}).waitFor();
  assert.deepEqual(errors, []);
});

test("committed remote edits update the library list without replacing an open draft", {timeout: 15000}, async t => {
  const scope = randomUUID(), token = randomUUID(), item = randomUUID();
  const database = await openLibrary(process.env.DATABASE_URL, scope);
  await database.put(item, randomUUID(), 0, {title: "Original reference", type: "book"});
  const server = api(database, scope, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await server.shutdown(); await database.close(); });
  const page = await browser.newPage();
  const noteSockets = [];
  page.on("websocket", socket => { if (socket.url().includes("/notes/")) noteSockets.push(socket); });
  const stream = page.waitForEvent("websocket", socket => socket.url().endsWith("/events"));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByLabel("Library ID").fill(scope);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", {name: "Open library"}).click();
  await stream;
  const initialRead = Promise.withResolvers(), releaseRead = Promise.withResolvers();
  let delayFirstRead = true;
  await page.route("**/items/" + item, async route => {
    if (route.request().method() !== "GET" || !delayFirstRead) return route.continue();
    delayFirstRead = false;
    const response = await route.fetch();
    initialRead.resolve();
    await releaseRead.promise;
    await route.fulfill({response});
  });
  try {
    await page.getByRole("button", {name: "Original reference", exact: true}).click();
    await initialRead.promise;
    await database.patch(item, randomUUID(), 1, {title: "Changed while opening"});
    await page.getByRole("button", {name: "Changed while opening", exact: true}).waitFor();
  } finally { releaseRead.resolve(); }
  const input = page.getByLabel("Title", {exact: true});
  const note = page.getByLabel("Shared note", {exact: true});
  await page.waitForFunction(() => document.getElementById("title").value === "Changed while opening", undefined, {timeout: 5000});
  await page.getByText("Connected", {exact: true}).waitFor();
  await note.focus();
  await database.patch(item, randomUUID(), 2, {title: "Live title from a collaborator"});
  await page.waitForFunction(() => document.getElementById("title").value === "Live title from a collaborator", undefined, {timeout: 5000});
  assert.equal(await note.evaluate(editor => editor === document.activeElement), true);
  assert.equal(noteSockets.length, 1);
  await input.fill("Local unsaved draft");
  await database.patch(item, randomUUID(), 3, {title: "Edited by a collaborator"});
  await page.getByRole("button", {name: "Edited by a collaborator", exact: true}).waitFor();
  assert.equal(await input.inputValue(), "Local unsaved draft");
  await page.getByRole("button", {name: "Save reference", exact: true}).click();
  await page.getByText("These fields changed while you were editing.").waitFor();
  assert.match(await page.locator("#conflictFields").innerText(), /Edited by a collaborator.*Local unsaved draft/);
});
