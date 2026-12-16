import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import http from "node:http";
import {createHash, randomUUID} from "node:crypto";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright";
import {openLibrary} from "../service/library.mjs";
import {libraryContext} from "../service/context.mjs";
import {tokenDigest} from "../service/members.mjs";
import {api, apiServer} from "../service/server.mjs";
import {pageReference} from "./extract.mjs";

test("page capture selects the primary Schema.org work and keeps explicit citation tags", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const host = "https://press.example.org";
  const scholarly = {"@context": "https://schema.org", "@graph": [
    {"@type": "Book", name: "Related book", url: host + "/elsewhere", isbn: "9780306406157"},
    {"@type": "WebPage", "@id": "#page", mainEntity: {"@id": "#paper"}},
    {"@type": "https://schema.org/ScholarlyArticle", "@id": "#paper", headline: "Publisher's short heading",
      author: {"@id": "#author"}, sameAs: "https://doi.org/10.5555/Field",
      datePublished: "2023-09-08", pageStart: 21, pageEnd: 37, isPartOf: {"@id": "#issue"}},
    {"@type": "Person", "@id": "#author", givenName: "Ana", familyName: "Pérez"},
    {"@type": "PublicationIssue", "@id": "#issue", issueNumber: 2, isPartOf: {"@id": "#volume"}},
    {"@type": "PublicationVolume", "@id": "#volume", volumeNumber: 17, isPartOf: {"@id": "#journal"}},
    {"@type": "Periodical", "@id": "#journal", name: "Estuary Studies", issn: "1234-5679"}
  ]};
  const unrelated = {"@context": "https://schema.org", "@type": "Book", name: "Not this page", url: host + "/other"};
  const ambiguous = {"@context": "https://schema.org", "@graph": [
    {"@type": "Book", name: "Book one"}, {"@type": "Movie", name: "Film two"}
  ]};
  const unrelatedToPrimary = {"@context": "https://schema.org", "@graph": [
    {"@type": "WebPage", mainEntity: {"@type": "Product", name: "Featured product"}}, {"@type": "Book", name: "Book recommendation"}
  ]};
  const legislation = {"@context": "https://schema.org", "@type": "Legislation", name: "Coastal protection ordinance",
    legislationPassedBy: {"@type": "Organization", name: "Coastal Assembly"}, jurisdiction: {name: "North District"},
    legislationIdentifier: "ND-12", legislationType: "Ordinance", legislationDate: "2024-02-29"};
  const dataset = {"@context": "https://schema.org", "@type": "Dataset", name: "Tidal observations",
    identifier: {"@type": "PropertyValue", propertyID: "DOI", value: "10.5555/Dataset"}};
  const pages = new Map([
    ["/paper", {structured: scholarly, head: '<meta name="citation_title" content="Tidal surveys">' +
      '<meta name="citation_author" content="A. Pérez"><link rel="canonical" href="/paper">' +
      '<script type="application/ld+json">{broken</script>'}],
    ["/unrelated", {structured: unrelated}], ["/ambiguous", {structured: ambiguous}],
    ["/product", {structured: unrelatedToPrimary}], ["/ordinance", {structured: legislation}], ["/dataset", {structured: dataset}],
    ["/conflicting-identifiers", {structured: {...dataset, sameAs: "https://doi.org/10.5555/DifferentDataset"}}]
  ]);
  await page.route(host + "/**", async route => {
    const {structured, head = ""} = pages.get(new URL(route.request().url()).pathname);
    await route.fulfill({contentType: "text/html; charset=utf-8", body: `<!doctype html><title>Plain page</title>${head}` +
      `<script type="application/ld+json">${JSON.stringify(structured)}</script>`});
  });
  await page.goto(host + "/paper?tracking=1");
  assert.deepEqual((await page.evaluate(pageReference)).reference, {title: "Tidal surveys", URL: host + "/paper",
    type: "article-journal", author: [{literal: "A. Pérez"}], DOI: "10.5555/field", "container-title": "Estuary Studies",
    ISSN: "1234-5679", volume: "17", issue: "2", page: "21-37", issued: {"date-parts": [[2023, 9, 8]]}});
  for (const path of ["/unrelated", "/ambiguous", "/product"]) {
    await page.goto(host + path);
    assert.deepEqual((await page.evaluate(pageReference)).reference, {title: "Plain page", type: "webpage", URL: host + path});
  }
  await page.goto(host + "/ordinance");
  assert.deepEqual((await page.evaluate(pageReference)).reference, {title: "Coastal protection ordinance", type: "legislation",
    URL: host + "/ordinance", authority: "Coastal Assembly", jurisdiction: "North District", number: "ND-12", genre: "Ordinance",
    issued: {"date-parts": [[2024, 2, 29]]}});
  await page.goto(host + "/dataset");
  assert.deepEqual((await page.evaluate(pageReference)).reference, {title: "Tidal observations", type: "dataset",
    URL: host + "/dataset", DOI: "10.5555/dataset"});
  await page.goto(host + "/conflicting-identifiers");
  assert.deepEqual((await page.evaluate(pageReference)).reference, {title: "Tidal observations", type: "dataset",
    URL: host + "/conflicting-identifiers"});
});

test("Chromium captures Zotero metadata and publisher PDFs, preserves arXiv revisions and falls back during outages", {timeout: 30000}, async t => {
  const scope = randomUUID(), owner = randomUUID();
  const fileRoot = await mkdtemp(join(tmpdir(), "metis-connector-test-"));
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const member = await db.members.issue({name: "Browser", role: "capture"});
  const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const downloads = [];
  let untrustedPdfRequests = 0;
  const external = "https://press.example.org";
  const translations = [];
  const earlierDoi = "10.5555/field-before-transfer";
  const editionTitle = "Two editions from one publisher";
  const translationStarted = Promise.withResolvers();
  let publisherAddedDoi = false;
  let incompleteTranslation;
  const publisher = http.createServer(async (req, res) => {
    const route = new URL(req.url, "http://placeholder").pathname;
    if (route === "/web" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url = Buffer.concat(chunks).toString("utf8");
      translations.push(url);
      if (url === external + "/slow-translator") {
        incompleteTranslation = res;
        res.writeHead(200, {"content-type": "application/json"});
        res.write("[", () => translationStarted.resolve());
        return;
      }
      if (url !== external + "/translated") {
        res.writeHead(502);
        return res.end();
      }
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify([{key: "WP62MAR5", itemType: "film", title: "Film found by Zotero", url,
        videoRecordingFormat: "Celluloid", distributor: "Field Studio",
        creators: [{creatorType: "director", firstName: "Jen", lastName: "Rivera"},
          {creatorType: "scriptwriter", name: "Sounding Lab"}]},
      {itemType: "attachment", parentItem: "WP62MAR5", contentType: "application/pdf", url: external + "/translated.pdf"}]));
    }
    if (route === "/field-19.pdf") {
      downloads.push({cookie: req.headers.cookie, authorization: req.headers.authorization, referer: req.headers.referer});
      res.setHeader("content-type", "application/pdf");
      return res.end(bytes);
    }
    if (route === "/private.pdf") {
      res.setHeader("content-type", "text/html");
      return res.end("<title>Sign in to read this paper</title>");
    }
    if (route === "/redirect.pdf") {
      res.writeHead(302, {location: "/outside.pdf"});
      return res.end();
    }
    if (route === "/outside.pdf") {
      untrustedPdfRequests++;
      res.setHeader("content-type", "application/pdf");
      return res.end(bytes);
    }
    if (route === "/art/enriched") {
      res.setHeader("content-type", "text/html");
      return res.end(`<!doctype html><title>Changing metadata</title>
        <link rel="canonical" href="${route}">
        <meta name="citation_title" content="Measurements from the field">
        <meta name="citation_journal_title" content="Example Journal">
        ${publisherAddedDoi ? '<meta name="citation_doi" content="10.5555/added-doi"><meta name="citation_pdf_url" content="/field-19.pdf">' : ''}`);
    }
    if (route === "/films/enriched") {
      res.setHeader("content-type", "text/html");
      const metadata = {"@context": "https://schema.org", "@type": "Movie", name: "Estuary Survey Film",
        sameAs: "https://doi.org/10.5555/enriched-film", director: {"@type": "Person", name: "Amina Bell"}};
      return res.end(`<!doctype html><title>Estuary survey film</title><link rel="canonical" href="${route}">
        ${publisherAddedDoi ? '<meta name="citation_pdf_url" content="/field-19.pdf"><script type="application/ld+json">' +
          JSON.stringify(metadata) + '</script>' : ''}`);
    }
    const field = route === "/art/19", transferred = route === "/art/transferred", edition = route.startsWith("/editions/");
    const pdf = route === "/art/foreign" ? "http://localhost:" + publisher.address().port + "/outside.pdf"
      : field || transferred ? "field-19.pdf?download=1" : route === "/art/redirect" ? "/redirect.pdf" : "/private.pdf";
    res.setHeader("content-type", "text/html");
    res.setHeader("set-cookie", "publisher_session=example; Path=/; SameSite=Lax");
    res.end(`<!doctype html><title>Publisher</title>
      <base href="/">
      <link rel="canonical" href="${route}">
      <meta name="citation_title" content="${edition ? editionTitle : field ? "Field measurements" : "Different article"}">
      <meta name="citation_pdf_url" content="${pdf}">
      <meta name="citation_journal_title" content="Example Journal">
      <meta name="citation_author" content="A. First">
      <meta name="citation_author" content="B. Second">
      <meta name="citation_doi" content="${transferred ? earlierDoi : "10.5555/" + (edition ? "same-editions" : field ? "FIELD19" : route.at(-1))}">
      <meta name="citation_publication_date" content="2021-08-31">
      <meta name="citation_firstpage" content="102">
      <meta name="citation_lastpage" content="111">`);
  });
  publisher.listen(0, "127.0.0.1");
  await once(publisher, "listening");
  const priorTranslator = process.env.METIS_ZOTERO_TRANSLATOR_URL;
  process.env.METIS_ZOTERO_TRANSLATOR_URL = "http://127.0.0.1:" + publisher.address().port;
  let server;
  try { server = api(db, scope, owner, fileRoot, null, null); }
  finally {
    if (priorTranslator === undefined) delete process.env.METIS_ZOTERO_TRANSLATOR_URL;
    else process.env.METIS_ZOTERO_TRANSLATOR_URL = priorTranslator;
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    incompleteTranslation?.destroy();
    await server.shutdown();
    await new Promise(resolve => publisher.close(resolve));
    await db.close();
    await rm(fileRoot, {recursive: true, force: true});
  });
  const extension = join(fileRoot, "extension");
  await cp(fileURLToPath(new URL("./", import.meta.url)), extension, {recursive: true});
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.host_permissions.push("https://arxiv.org/*", external + "/*");
  await writeFile(manifestPath, JSON.stringify(manifest));
  let context, settings;
  async function openProfile() {
    context = await chromium.launchPersistentContext(join(fileRoot, "profile"), {channel: "chromium",
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension]});
    const [running] = context.serviceWorkers();
    const worker = running ?? await context.waitForEvent("serviceworker", {timeout: 10000});
    const extensionId = new URL(worker.url()).hostname;
    settings = context.pages()[0];
    await settings.goto("chrome-extension://" + extensionId + "/settings.html");
  }
  try {
    await openProfile();
    await settings.getByLabel("Server origin").fill("http://127.0.0.1:" + server.address().port);
    await settings.getByLabel("Library ID").fill(scope);
    await settings.getByLabel("Browser capture token").fill(member.token);
    await settings.getByRole("button", {name: "Connect library"}).click();
    await settings.getByText("Connected.", {exact: false}).waitFor();
    assert.equal(await settings.getByLabel("Browser capture token").inputValue(), "");
    const source = await context.newPage();
    const publisherOrigin = "http://127.0.0.1:" + publisher.address().port;
    const articleUrl = publisherOrigin + "/art/19?campaign=1";
    await source.goto(articleUrl);
    const capturePage = (pageUrl = articleUrl) => settings.evaluate(async url => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(entry => entry.url === url);
      const {connection} = await chrome.storage.local.get("connection");
      const {captureTab} = await import("./capture-tab.mjs");
      return captureTab(tab, connection);
    }, pageUrl);
    let uploads = 0;
    const pdfRoute = /\/capture\/[^/]+\/pdf\/[a-f0-9]{64}$/;
    const receiptRoute = /\/receipts\/[a-f0-9-]{36}$/;
    await settings.route(pdfRoute, async route => {
      uploads++;
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      await route.abort("connectionreset");
    });
    const receipt = await capturePage();
    assert.equal(uploads, 1);
    assert.equal(receipt.created, true);
    assert.equal(receipt.pdf, "attached");
    assert.equal(receipt.sha256, sha256);
    assert.deepEqual((await db.get(receipt.id)).data, {
      id: receipt.id, type: "article-journal", title: "Field measurements",
      URL: publisherOrigin + "/art/19",
      DOI: "10.5555/field19", "container-title": "Example Journal", page: "102-111",
      author: [{literal: "A. First"}, {literal: "B. Second"}], issued: {"date-parts": [[2021, 8, 31]]},
      attachments: [{name: "field-19.pdf", sha256, size: bytes.length, contentType: "application/pdf", source: "browser-capture"}]
    });
    await settings.unroute(pdfRoute);
    let refused, retried = false;
    await settings.route(receiptRoute, route => route.fulfill({status: 403,
      json: {error: "This credential is limited to browser capture"}}));
    await settings.route(pdfRoute, async route => {
      const key = route.request().headers()["idempotency-key"];
      if (!refused) {
        refused = {key, at: performance.now()};
        return route.fulfill({status: 429, headers: {"retry-after": "1"},
          json: {error: "Attachment upload capacity is busy", details: {capacity: "library", retryAfter: 1}}});
      }
      assert.equal(key, refused.key);
      assert.ok(performance.now() - refused.at >= 900);
      retried = true;
      await route.continue();
    });
    const duplicate = await capturePage();
    assert.equal(retried, true);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.id, receipt.id);
    assert.equal(duplicate.pdf, "existing");
    await settings.unroute(pdfRoute);
    await settings.unroute(receiptRoute);
    assert.deepEqual(downloads, Array.from({length: 2}, () => ({cookie: undefined, authorization: undefined, referer: undefined})));
    const stored = await fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/blobs/" + sha256,
      {headers: {authorization: "Bearer " + owner}});
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
    await settings.waitForFunction(async ({origin, scope, owner}) => {
      const url = origin + "/v1/libraries/" + scope + "/search?q=archive+1974";
      const response = await fetch(url, {headers: {authorization: "Bearer " + owner}});
      return response.ok && (await response.json()).hits.some(hit => hit.page === 2 && hit.method === "ocr");
    }, {origin: "http://127.0.0.1:" + server.address().port, scope, owner});

    const alias = randomUUID();
    const imported = await db.importReferencePackage(randomUUID(), createHash("sha256").update(alias).digest("hex"),
      {id: randomUUID(), title: "Earlier transfer", type: "article-journal", DOI: "10.5555/field19"}, [], undefined, {
        aliases: [alias], aliasIdentifiers: [{id: alias, kind: "doi", value: createHash("sha256").update(earlierDoi).digest("hex")}]
      });
    assert.equal(imported.id, receipt.id);
    const transferredUrl = publisherOrigin + "/art/transferred";
    await source.goto(transferredUrl);
    let matchedUploads = 0;
    const retainedRevision = (await db.get(receipt.id)).revision;
    await settings.route(pdfRoute, async route => {
      matchedUploads++;
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      await route.abort("connectionreset");
    });
    const reused = await capturePage(transferredUrl);
    await settings.unroute(pdfRoute);
    assert.equal(matchedUploads, 1);
    assert.equal(reused.pdf, "existing");
    assert.equal(reused.attachmentItem, receipt.id);
    assert.equal(reused.revision, retainedRevision);
    assert.equal((await db.get(reused.id)).duplicateOf, receipt.id);
    assert.deepEqual((await db.get(receipt.id)).data.attachments.map(file => file.sha256), [sha256]);

    const enrichedUrl = publisherOrigin + "/art/enriched";
    await source.goto(enrichedUrl);
    const plain = await capturePage(enrichedUrl);
    assert.equal(plain.created, true);
    await db.patch(plain.id, randomUUID(), (await db.get(plain.id)).revision, {title: "My checked measurements"});
    const filmUrl = publisherOrigin + "/films/enriched";
    await source.goto(filmUrl);
    const plainFilm = await capturePage(filmUrl);
    assert.equal(plainFilm.created, true);
    const olderFilm = await db.get(plainFilm.id);
    assert.equal(olderFilm.data.type, "webpage");
    await db.patch(plainFilm.id, randomUUID(), olderFilm.revision, {publisher: "Reviewed publisher"});
    publisherAddedDoi = true;
    await source.goto(enrichedUrl);
    const enriched = await capturePage(enrichedUrl);
    assert.deepEqual({id: enriched.id, created: enriched.created, pdf: enriched.pdf}, {id: plain.id, created: false, pdf: "attached"});
    const {data: preserved} = await db.get(plain.id);
    assert.equal(preserved.title, "My checked measurements");
    assert.equal(preserved.DOI, undefined);
    assert.deepEqual(preserved.attachments.map(file => file.sha256), [sha256]);

    await source.goto(filmUrl);
    const enrichedFilm = await capturePage(filmUrl);
    assert.deepEqual({id: enrichedFilm.id, created: enrichedFilm.created, pdf: enrichedFilm.pdf},
      {id: plainFilm.id, created: false, pdf: "attached"});
    const keptFilm = await db.get(plainFilm.id);
    assert.equal(keptFilm.data.publisher, "Reviewed publisher");
    assert.deepEqual(keptFilm.data.attachments.map(file => file.sha256), [sha256]);
    assert.deepEqual(await db.resolveReferenceLink(plainFilm.id, sha256),
      {id: plainFilm.id, matchedBy: "id", attachmentAvailable: true});

    for (const path of ["/art/private", "/art/foreign", "/art/redirect"]) {
      const url = publisherOrigin + path;
      await source.goto(url);
      const partial = await capturePage(url);
      assert.equal(partial.pdf, "unavailable");
      assert.equal((await db.get(partial.id)).data.attachments, undefined);
    }
    assert.equal(untrustedPdfRequests, 0);
    const privatePage = publisherOrigin + "/art/private";
    await source.goto(privatePage);
    const partial = await capturePage(privatePage);
    const missing = settings.locator("#pdf-recoveries li").filter({hasText: " · private.pdf"});
    await missing.waitFor();
    assert.equal(await missing.count(), 1);
    const file = missing.locator("input[type=file]");
    await file.setInputFiles({name: "Invalid.pdf", mimeType: "application/pdf", buffer: Buffer.from("<html>Not a PDF</html>")});
    await settings.getByText("Choose a valid PDF file.", {exact: true}).waitFor();
    assert.equal((await db.get(partial.id)).data.attachments, undefined);
    await file.setInputFiles({name: "Publisher copy.pdf", mimeType: "application/pdf", buffer: bytes});
    await settings.getByText("PDF attached in Metis.", {exact: true}).waitFor();
    assert.deepEqual((await db.get(partial.id)).data.attachments, [{name: "Publisher copy.pdf", sha256, size: bytes.length,
      contentType: "application/pdf", source: "browser-capture"}]);
    await missing.waitFor({state: "hidden"});

    const versions = ["first", "revised"].map(version => ({
      page: publisherOrigin + "/editions/" + version,
      contents: Buffer.concat([bytes, Buffer.from("\n% Publisher edition " + version + "\n")])
    }));
    for (const version of versions) {
      const url = version.page + "?access=do-not-display";
      await source.goto(url);
      version.receipt = await capturePage(url);
      assert.equal(version.receipt.pdf, "unavailable");
    }
    assert.equal(versions[0].receipt.id, versions[1].receipt.id);
    assert.equal(versions[1].receipt.created, false);
    const editionRequests = () => settings.locator("#pdf-recoveries li").filter({hasText: editionTitle});
    await editionRequests().nth(1).waitFor({timeout: 5000});
    assert.equal(await editionRequests().count(), 2);
    assert.equal(await editionRequests().filter({hasText: "do-not-display"}).count(), 0);

    const arxiv = "https://arxiv.org", number = "2401.12345", record = arxiv + "/abs/" + number;
    const oldPdf = Buffer.concat([bytes, Buffer.from("\n% Older revision\n")]);
    const arxivDownloads = [];
    await context.route(arxiv + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/abs/")) {
        return route.fulfill({contentType: "text/html", body: `<!doctype html><title>arXiv</title>
          <meta name="citation_title" content="A preprint on field measurements">
          <meta name="citation_author" content="Example, Ari">
          <meta name="citation_date" content="2024/01/10">
          <meta name="citation_doi" content="10.5555/published-journal-version">
          <meta name="citation_pdf_url" content="/pdf/${number}">
          <div class="submission-history"><strong>[v4]</strong></div>`});
      }
      arxivDownloads.push(path);
      return route.fulfill({contentType: "application/pdf", body: path.endsWith("v2") ? oldPdf : bytes});
    });
    await source.goto(record + "v2");
    const older = await capturePage(record + "v2");
    assert.equal(older.pdf, "attached");
    await source.goto(record);
    const current = await capturePage(record);
    assert.equal(current.pdf, "attached");
    assert.equal(current.id, older.id);
    assert.deepEqual(arxivDownloads, ["/pdf/" + number + "v2", "/pdf/" + number + "v4"]);
    const {attachments, ...preprint} = (await db.get(older.id)).data;
    assert.deepEqual(preprint, {id: older.id, type: "article", genre: "Preprint", title: "A preprint on field measurements",
      author: [{family: "Example", given: "Ari"}], issued: {"date-parts": [[2024, 1, 10]]},
      publisher: "arXiv", number, URL: record, DOI: "10.48550/arxiv." + number});
    assert.deepEqual(attachments.map(({name, sha256}) => ({name, sha256})), [
      {name: `arXiv ${number}v2.pdf`, sha256: createHash("sha256").update(oldPdf).digest("hex")},
      {name: `arXiv ${number}v4.pdf`, sha256}
    ]);

    const translatedPdfStarted = Promise.withResolvers(), sendTranslatedPdf = Promise.withResolvers();
    await context.route(external + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/translated.pdf") {
        translatedPdfStarted.resolve();
        await sendTranslatedPdf.promise;
        return route.fulfill({contentType: "application/pdf", body: bytes});
      }
      if (path === "/unavailable") {
        const movie = {"@context": "https://schema.org", "@type": "Movie", name: "Film from page metadata",
          director: [{"@type": "Person", name: "Amina Bell"}], actor: [{"@type": "Person", name: "Sam Ng"}],
          genre: "Documentary", datePublished: "2025-06-08"};
        return route.fulfill({contentType: "text/html", body: '<!doctype html><title>Publisher title</title>' +
          `<script type="application/ld+json">${JSON.stringify(movie)}</script>`});
      }
      return route.fulfill({contentType: "text/html", body: "<!doctype html><title>Fallback title from the page</title>"});
    });
    const translatedPage = external + "/translated?utm_source=test#details";
    await source.goto(translatedPage);
    const translatedCapture = capturePage(translatedPage);
    try {
      await Promise.race([translatedPdfStarted.promise, translatedCapture.then(result => {
        throw new Error("Capture finished before the translated PDF was requested", {cause: result});
      })]);
      await settings.locator("#captures li").filter({hasText: "Film found by Zotero"}).waitFor({timeout: 2500});
    } finally { sendTranslatedPdf.resolve(); }
    const translated = await translatedCapture;
    assert.equal(translated.pdf, "attached");
    const translatedRecord = (await db.get(translated.id)).data;
    assert.equal(translatedRecord.title, "Film found by Zotero");
    assert.equal(translatedRecord.type, "motion_picture");
    assert.deepEqual(translatedRecord.director, [{given: "Jen", family: "Rivera"}]);
    assert.deepEqual(translatedRecord["script-writer"], [{literal: "Sounding Lab"}]);
    assert.equal(translatedRecord.publisher, "Field Studio");
    assert.equal(translatedRecord.medium, "Celluloid");
    assert.equal(translatedRecord.attachments[0].sha256, sha256);
    await source.goto(external + "/unavailable");
    const fallback = await capturePage(external + "/unavailable");
    assert.deepEqual((await db.get(fallback.id)).data, {id: fallback.id, URL: external + "/unavailable",
      type: "motion_picture", title: "Film from page metadata", director: [{literal: "Amina Bell"}],
      performer: [{literal: "Sam Ng"}], genre: "Documentary", issued: {"date-parts": [[2025, 6, 8]]}});
    assert.deepEqual(translations, [external + "/translated", external + "/unavailable"]);

    const slowPage = external + "/slow-translator", fallbackTitle = "Report awaiting Zotero metadata";
    await context.route(slowPage, route => route.fulfill({contentType: "text/html",
      body: `<!doctype html><title>${fallbackTitle}</title><meta name="citation_doi" content="10.5555/slow-translation">`}));
    await source.goto(slowPage);
    const captureInProgress = capturePage(slowPage).catch(error => error);
    await Promise.race([translationStarted.promise, captureInProgress.then(result => {
      throw new Error("Capture finished before the translator began responding", {cause: result});
    })]);
    await settings.locator("#captures li").filter({hasText: fallbackTitle}).waitFor({timeout: 2500});
    assert.equal((await db.list(null, fallbackTitle)).items.length, 0);
    await context.close();
    await captureInProgress;
    incompleteTranslation.destroy();
    await openProfile();
    await editionRequests().nth(1).waitFor();
    const editionItem = versions[0].receipt.id;
    const pendingEditions = settings.locator("#captures li").filter({hasText: editionTitle});
    for (const {page, contents} of versions.toReversed()) {
      const editionRequest = editionRequests().filter({hasText: page});
      await editionRequest.locator('input[type="file"]').setInputFiles({name: "manuscript.pdf", mimeType: "application/pdf", buffer: contents});
      await editionRequest.waitFor({state: "hidden"});
      await pendingEditions.waitFor({state: "hidden"});
    }
    const versionFiles = (await db.get(editionItem)).data.attachments;
    assert.deepEqual(versionFiles.map(({name, sha256}) => ({name, sha256})), versions.toReversed().map(({contents}) => ({
      name: "manuscript.pdf", sha256: createHash("sha256").update(contents).digest("hex")
    })));
    await settings.waitForFunction(async ({origin, scope, owner, title}) => {
      const response = await fetch(origin + "/v1/libraries/" + scope + "/items?q=" + encodeURIComponent(title),
        {headers: {authorization: "Bearer " + owner}});
      const {items} = await response.json();
      return response.ok && items.length === 1;
    }, {origin: "http://127.0.0.1:" + server.address().port, scope, owner, title: fallbackTitle});
    const {items: [recovered]} = await db.list(null, fallbackTitle);
    const {data} = await db.get(recovered.id);
    assert.equal(data.title, fallbackTitle);
    assert.equal(data.DOI, "10.5555/slow-translation");
    assert.equal(data.URL, slowPage);
    assert.deepEqual(translations, [external + "/translated", external + "/unavailable", slowPage]);
    await settings.getByRole("button", {name: "Disconnect"}).click();
    await settings.getByText("Disconnected", {exact: true}).waitFor();
    assert.equal(await settings.evaluate(() => chrome.storage.local.get("connection").then(value => Object.hasOwn(value, "connection"))), false);
  } finally { await context?.close(); }
});

test("Chromium replays a queued capture across restarts using its original connection and receipts", {timeout: 100000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-capture-recovery-"));
  const scope = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const original = await db.members.issue({name: "Original connector", role: "capture"});
  const other = await db.members.issue({name: "Second connector", role: "capture"});
  const owner = randomUUID();
  const apiServer = api(db, scope, owner, join(root, "blobs"), null, null);
  const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const digest = createHash("sha256").update(bytes).digest("hex");
  let mode = "offline", publisherAvailable = true, downloads = 0;
  const downloadStarted = Promise.withResolvers();
  const committedPdf = Promise.withResolvers();
  const recoveredPdf = Promise.withResolvers();
  let incompleteDownload, lostReferenceKey, lostPdfKey, pendingUploadResponse;
  const attempts = [], lookups = [];
  const proxy = http.createServer(async (req, res) => {
    try {
      const upload = req.method === "PUT";
      const capture = req.method === "POST" || upload;
      const body = capture ? Buffer.concat(await Array.fromAsync(req)) : undefined;
      if (capture) attempts.push({method: req.method, path: req.url, key: req.headers["idempotency-key"],
        bodyHash: createHash("sha256").update(body).digest("hex"), original: req.headers.authorization === "Bearer " + original.token});
      const lookup = req.method === "GET" && /\/receipts\/([a-f0-9-]{36})$/.exec(req.url)?.[1];
      if (lookup) {
        lookups.push({key: lookup, original: req.headers.authorization === "Bearer " + original.token});
        if (mode === "lose-reference" && lookup === lostReferenceKey) {
          res.writeHead(503, {"content-type": "application/json"});
          return res.end(JSON.stringify({error: "Receipt temporarily unavailable"}));
        }
      }
      if (capture && (mode === "offline" || mode === "blocked")) {
        const blocked = mode === "blocked";
        res.writeHead(blocked ? 422 : 503, {"content-type": "application/json", ...(!blocked && {"retry-after": "2"})});
        return res.end(JSON.stringify({error: blocked ? "Test capture rejection" : "Metis is temporarily offline"}));
      }
      const response = await fetch("http://127.0.0.1:" + apiServer.address().port + req.url,
        {method: req.method, body, headers: Object.fromEntries(Object.entries(req.headers).filter(([key]) =>
          ["authorization", "content-type", "idempotency-key", "x-metis-filename"].includes(key)))});
      const reply = Buffer.from(await response.arrayBuffer());
      if (upload && response.ok && mode === "lose-pdf") {
        lostPdfKey = req.headers["idempotency-key"];
        pendingUploadResponse = res;
        committedPdf.resolve();
        return;
      }
      if (capture && !upload && response.ok && mode === "lose-reference") {
        lostReferenceKey = req.headers["idempotency-key"];
        res.writeHead(response.status, {"content-type": "application/json", "content-length": reply.length});
        res.write(reply.subarray(0, 1));
        await delay(30);
        return res.destroy();
      }
      res.writeHead(response.status, {"content-type": "application/json"});
      res.end(reply);
      if (lookup && lookup === lostPdfKey && response.ok) recoveredPdf.resolve();
    } catch (error) {
      res.destroy(error);
    }
  });
  const publisher = http.createServer((req, res) => {
    if (!publisherAvailable) {
      res.writeHead(410);
      return res.end();
    }
    if (req.url === "/version.pdf") {
      downloads++;
      res.writeHead(200, {"content-type": "application/pdf"});
      return res.end(bytes);
    }
    if (req.url === "/private-version.pdf") {
      res.writeHead(403);
      return res.end();
    }
    if (req.url === "/interrupted.pdf") {
      incompleteDownload = res;
      res.writeHead(200, {"content-type": "application/pdf", "content-length": bytes.length});
      res.write(bytes.subarray(0, 32), () => downloadStarted.resolve());
      return;
    }
    const manual = req.url === "/manual";
    const interrupted = req.url === "/interrupted";
    res.writeHead(200, {"content-type": "text/html"});
    res.end(`<!doctype html><title>${manual ? "Restricted field report" : interrupted ? "Interrupted field report" : "Queued field report"}</title>
      <meta name="citation_doi" content="10.5555/${manual ? "restricted" : interrupted ? "interrupted" : "queued"}">
      <meta name="citation_pdf_url" content="${manual ? "/private-version.pdf" : interrupted ? "/interrupted.pdf" : "/version.pdf"}">`);
  });
  const servers = [apiServer, proxy, publisher];
  await Promise.all(servers.map(server => once(server.listen(0, "127.0.0.1"), "listening")));
  t.after(async () => {
    await Promise.all([apiServer.shutdown(), ...[proxy, publisher].map(server => new Promise(resolve => server.close(resolve)))]);
    await db.close();
    await rm(root, {recursive: true, force: true});
  });
  const origin = "http://127.0.0.1:" + proxy.address().port;
  const article = "http://127.0.0.1:" + publisher.address().port + "/paper";
  const extension = fileURLToPath(new URL("./", import.meta.url));
  let context, extensionUrl, settings;
  async function openProfile() {
    context = await chromium.launchPersistentContext(join(root, "profile"), {channel: "chromium",
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension]});
    if (!extensionUrl) {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", {timeout: 10000});
      extensionUrl = "chrome-extension://" + new URL(worker.url()).hostname + "/settings.html";
    }
    settings = context.pages()[0];
    await settings.goto(extensionUrl);
  }
  async function connect(member) {
    const connected = settings.getByText("Connected.", {exact: false});
    if (await connected.isVisible()) {
      await settings.getByRole("button", {name: "Disconnect"}).click();
      await settings.getByText("Disconnected", {exact: true}).waitFor();
    }
    await settings.getByLabel("Server origin").fill(origin);
    await settings.getByLabel("Library ID").fill(scope);
    await settings.getByLabel("Browser capture token").fill(member.token);
    await settings.getByRole("button", {name: "Connect library"}).click();
    await connected.waitFor();
  }
  const capture = url => settings.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(entry => entry.url === url);
    const {connection} = await chrome.storage.local.get("connection");
    const {captureTab} = await import("./capture-tab.mjs");
    return captureTab(tab, connection);
  }, url);
  const pending = () => settings.locator("#pending");
  const retry = () => settings.getByRole("button", {name: "Retry connected library"});
  const retryManually = async () => {
    await retry().click();
    await settings.getByText("This connection still has pending captures.", {exact: true}).waitFor();
  };
  try {
    await openProfile();
    await connect(original);
    const source = await context.newPage();
    await source.goto(article);
    assert.deepEqual(await capture(article), {queued: true, blocked: false, pdf: "queued"});
    await settings.getByText("Reference and PDF queued", {exact: false}).waitFor();
    const [initial] = attempts;
    assert.equal(attempts.length, 1);
    assert.ok(initial.original);
    assert.equal(downloads, 1);
    assert.equal((await db.list(null, "")).items.length, 0);
    await source.close();
    publisherAvailable = false;

    await connect(other);
    await context.close();
    await openProfile();
    await settings.getByText("Waiting for its original connection", {exact: false}).waitFor();
    assert.ok(await retry().isDisabled());
    assert.equal(attempts.length, 1);
    const persisted = await settings.evaluate(async () => {
      const {pendingCaptures} = await import("./capture-store.mjs");
      const [draft] = await pendingCaptures();
      return [draft.scope, draft.id, draft.pdf.key, draft.pdf.data.size];
    });
    assert.equal(persisted[0].includes(original.token), false);
    assert.equal(persisted[1], initial.key);
    assert.equal(persisted[3], bytes.length);

    mode = "lose-reference";
    await connect(original);
    const waitForServer = await settings.evaluate(async () => {
      const {pendingCaptures} = await import("./capture-store.mjs");
      return (await pendingCaptures())[0].serverRetryAt - Date.now();
    });
    await delay(Math.max(0, waitForServer) + 50);
    await retryManually();
    assert.deepEqual(attempts, [initial, initial], await settings.locator("#captures").textContent());
    assert.deepEqual(lookups, Array.from({length: 2}, () => ({key: initial.key, original: true})));
    const {items: [item]} = await db.list(null, "");
    assert.equal((await db.get(item.id)).data.attachments, undefined);
    const retained = randomUUID();
    await db.put(retained, randomUUID(), 0, {type: "article-journal", title: "Retained field report"});
    await db.markDuplicate(item.id, randomUUID(), {baseRevision: item.revision, target: retained, targetRevision: 1});

    mode = "lose-pdf";
    await retry().click();
    await committedPdf.promise;
    const beforeRestart = await settings.evaluate(async () => {
      const {pendingCaptures} = await import("./capture-store.mjs");
      const [draft] = await pendingCaptures();
      return {sentKey: draft.sentKey, attempts: draft.attempts, reference: draft.receipt.id};
    });
    assert.deepEqual(beforeRestart, {sentKey: persisted[2], attempts: 0, reference: item.id});
    assert.equal(attempts.filter(({method}) => method === "POST").length, 2);
    const [firstUpload] = attempts.filter(({method}) => method === "PUT");
    assert.ok(firstUpload.original);
    assert.equal(firstUpload.key, persisted[2]);
    assert.equal(firstUpload.bodyHash, digest);
    assert.equal((await db.get(item.id)).data.attachments, undefined);
    assert.equal((await db.get(retained)).data.attachments.length, 1);

    await context.close();
    mode = "online";
    await openProfile();
    await recoveredPdf.promise;
    await pending().waitFor({state: "hidden", timeout: 65000});
    assert.equal(downloads, 1);
    assert.deepEqual(attempts.filter(({method}) => method === "POST"), [initial, initial]);
    assert.deepEqual(attempts.filter(({method}) => method === "PUT"), [firstUpload]);
    assert.deepEqual(lookups, [initial.key, initial.key, initial.key, firstUpload.key].map(key => ({key, original: true})));
    assert.equal((await db.list(null, "")).items.length, 1);
    const record = await db.get(retained);
    assert.deepEqual(record.data.attachments, [{name: "version.pdf", sha256: digest, size: bytes.length,
      contentType: "application/pdf", source: "browser-capture"}]);
    const url = "http://127.0.0.1:" + apiServer.address().port + "/v1/libraries/" + scope + "/blobs/" + digest;
    const stored = await fetch(url, {headers: {authorization: "Bearer " + owner}});
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);

    mode = "blocked";
    publisherAvailable = true;
    const rejected = await context.newPage();
    await rejected.goto(article);
    assert.deepEqual(await capture(article), {queued: true, blocked: true, pdf: "queued"});
    await settings.getByText("Test capture rejection", {exact: false}).waitFor();
    settings.once("dialog", dialog => dialog.accept());
    await settings.getByRole("button", {name: "Discard Queued field report"}).click();
    await pending().waitFor({state: "hidden"});
    assert.equal(attempts.length, 4);

    mode = "online";
    const manualUrl = new URL("/manual", article).href;
    await rejected.goto(manualUrl);
    const manual = await capture(manualUrl);
    assert.equal(manual.pdf, "unavailable");
    const metadataAttempt = attempts.at(-1);
    assert.equal(metadataAttempt.method, "POST");
    await context.close();
    await openProfile();
    await connect(other);
    const choosePdf = () => settings.getByRole("button", {name: "Choose PDF for Restricted field report"});
    await choosePdf().waitFor();
    assert.ok(await choosePdf().isDisabled());
    await connect(original);
    const savedPdf = settings.locator('#pdf-recoveries input[type="file"]');
    await savedPdf.setInputFiles({name: "Manual report.pdf", mimeType: "application/pdf", buffer: bytes});
    await settings.getByText("PDF attached in Metis.", {exact: true}).waitFor();
    assert.deepEqual(attempts.slice(-2), [metadataAttempt, {method: "PUT",
      path: metadataAttempt.path + "/" + metadataAttempt.key + "/pdf/" + digest,
      key: attempts.at(-1).key, bodyHash: digest, original: true}]);
    assert.equal((await db.get(manual.id)).data.attachments[0].name, "Manual report.pdf");
    assert.equal((await db.list(null, "")).items.length, 2);

    const interruptedUrl = new URL("/interrupted", article).href;
    const interruptedPage = await context.newPage();
    await interruptedPage.goto(interruptedUrl);
    mode = "offline";
    const captureInProgress = capture(interruptedUrl).catch(error => error);
    await Promise.race([downloadStarted.promise, captureInProgress.then(result => {
      throw new Error("Capture ended before the publisher started sending the PDF", {cause: result});
    })]);
    await pending().getByText("Interrupted field report", {exact: false}).waitFor({timeout: 4000});
    const queuedId = await settings.evaluate(async () => {
      const {pendingCaptures} = await import("./capture-store.mjs");
      const [draft] = await pendingCaptures();
      return draft.id;
    });
    assert.equal((await db.list(null, "")).items.length, 2);
    assert.ok(attempts.every(attempt => attempt.key !== queuedId));
    await context.close();
    await captureInProgress;
    const attemptsBeforeRestart = attempts.length;
    publisherAvailable = false;
    mode = "online";
    await openProfile();
    const recovery = settings.locator("#pdf-recoveries").getByRole("listitem").filter({hasText: "Interrupted field report"});
    await recovery.waitFor({timeout: 45000});
    assert.deepEqual(attempts.slice(attemptsBeforeRestart).filter(attempt => attempt.key === queuedId).map(({method}) => method), ["POST"]);
    const before = (await db.list(null, "Interrupted field report")).items[0];
    assert.equal((await db.get(before.id)).data.attachments, undefined);
    await recovery.locator('input[type="file"]').setInputFiles({name: "Recovered field report.pdf", mimeType: "application/pdf", buffer: bytes});
    await settings.getByText("PDF attached in Metis.", {exact: true}).waitFor();
    assert.equal((await db.get(before.id)).data.attachments[0].sha256, digest);
    assert.equal((await db.list(null, "")).items.length, 3);
  } finally {
    incompleteDownload?.destroy();
    pendingUploadResponse?.destroy();
    await context?.close();
  }
});

test("a capture retry delay survives switching libraries and restarting Chromium", {timeout: 55000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-capture-pacing-"));
  const [first, second, owner] = Array.from({length: 3}, randomUUID);
  const libraries = new Map();
  let context, server;
  t.after(async () => {
    await context?.close();
    if (server?.listening) await server.shutdown();
    await Promise.all([...libraries.values()].map(({library}) => library.close()));
    await rm(root, {recursive: true, force: true});
  });
  async function destination(scope) {
    const library = await openLibrary(process.env.DATABASE_URL, scope);
    libraries.set(scope, libraryContext(library, scope, tokenDigest(owner), root));
    const {token} = await library.members.issue({name: "Capture queue test", role: "capture"});
    return {library: scope, token};
  }
  const initial = await destination(first), alternate = await destination(second);
  server = apiServer(scope => libraries.get(scope), {ready: async () => true, provider: null, discover: null});
  const [serve] = server.listeners("request");
  server.removeListener("request", serve);
  const attempts = [];
  let retryAt;
  server.on("request", (req, res) => {
    const [, , , library, action] = req.url.split("/");
    if (action === "capture" && ["POST", "PUT"].includes(req.method)) {
      attempts.push({library, method: req.method, key: req.headers["idempotency-key"]});
      if (library === first && req.method === "PUT" && !retryAt) {
        retryAt = Date.now() + 15_000;
        req.resume();
        return res.writeHead(429, {"content-type": "application/json", "retry-after": "15"})
          .end(JSON.stringify({error: "Attachment upload capacity is busy"}));
      }
    }
    return serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const extension = fileURLToPath(new URL("./", import.meta.url));
  let settings, settingsUrl;
  async function launch() {
    context = await chromium.launchPersistentContext(join(root, "profile"), {channel: "chromium",
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension]});
    if (!settingsUrl) {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", {timeout: 10000});
      settingsUrl = "chrome-extension://" + new URL(worker.url()).hostname + "/settings.html";
    }
    settings = context.pages()[0];
    await settings.goto(settingsUrl);
  }
  async function connect(config) {
    await settings.getByLabel("Server origin").fill(origin);
    await settings.getByLabel("Library ID").fill(config.library);
    await settings.getByLabel("Browser capture token").fill(config.token);
    await settings.getByRole("button", {name: "Connect library"}).click();
    await settings.waitForFunction(() => document.getElementById("token").value === "");
  }
  const pdf = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const queue = (reference, {includePdf = false} = {}) => settings.evaluate(async ({reference, bytes}) => {
    const {queueCapture, captureDestination} = await import("./capture-queue.mjs");
    const {preparePdfAttachment} = await import("./pdf-file.mjs");
    const {connection} = await chrome.storage.local.get("connection");
    const {scope} = await captureDestination(connection);
    const downloadPdf = bytes && (() => preparePdfAttachment(Uint8Array.from(bytes), "Queued.pdf"));
    return queueCapture({scope, id: crypto.randomUUID(), createdAt: Date.now(),
      reference: {type: "report", title: reference, URL: "https://publication.example/" + encodeURIComponent(reference)},
      pdfUnavailable: Boolean(bytes)}, {downloadPdf});
  }, {reference, bytes: includePdf ? [...pdf] : null});
  const firstAttempts = () => attempts.filter(attempt => attempt.library === first);
  await launch();
  await connect(initial);
  assert.deepEqual(await queue("First library PDF", {includePdf: true}), {queued: true, blocked: false, pdf: "queued"});
  assert.deepEqual(firstAttempts().map(({method}) => method), ["POST", "PUT"]);
  assert.equal((await queue("Another capture for the first library")).queued, true);
  assert.equal(firstAttempts().length, 2);
  await connect(alternate);
  assert.equal((await queue("Independent library capture")).created, true);
  assert.equal(attempts.filter(attempt => attempt.library === second).length, 1);
  await context.close();
  context = null;
  await launch();
  await connect(initial);
  const retry = settings.getByRole("button", {name: "Retry connected library"});
  await retry.click();
  await settings.getByText("This connection still has pending captures.", {exact: true}).waitFor();
  assert.equal(firstAttempts().length, 2);

  await delay(Math.max(0, retryAt - Date.now()) + 80);
  await retry.click();
  await settings.locator("#pending").waitFor({state: "hidden"});
  const [reference, rejected, retried, next] = firstAttempts();
  assert.deepEqual(retried, rejected);
  assert.equal(next.method, "POST");
  assert.notEqual(next.key, reference.key);
  const {library} = libraries.get(first);
  const {items: [record]} = await library.list(null, "First library PDF");
  assert.deepEqual((await library.get(record.id)).data.attachments.map(file => file.sha256), [createHash("sha256").update(pdf).digest("hex")]);

  retryAt = undefined;
  assert.equal((await queue("Discarded upload", {includePdf: true})).queued, true);
  settings.once("dialog", dialog => dialog.accept());
  await settings.getByRole("button", {name: "Discard Discarded upload", exact: true}).click();
  await settings.locator("#pending").waitFor({state: "hidden"});
  const afterDiscard = firstAttempts().length;
  assert.equal((await queue("Saved while the library is paced")).queued, true);
  assert.equal(firstAttempts().length, afterDiscard);
});

test("a slow connector sign-in in one tab preserves the connection saved in another tab", {timeout: 30000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-connector-settings-"));
  const [first, second, owner] = Array.from({length: 3}, randomUUID);
  const before = await openLibrary(process.env.DATABASE_URL, first);
  const after = await openLibrary(process.env.DATABASE_URL, second);
  const original = await before.members.issue({name: "Initial connector", role: "capture"});
  const slow = await before.members.issue({name: "Slow connector", role: "capture"});
  const alternate = await after.members.issue({name: "Alternate connector", role: "capture"});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const libraries = new Map([[first, before], [second, after]].map(([scope, library]) => [scope, libraryContext(library, scope, tokenDigest(owner), root)]));
  const server = apiServer(scope => libraries.get(scope), {ready: async () => true, provider: null, discover: null});
  const [serve] = server.listeners("request");
  server.removeListener("request", serve);
  server.on("request", async (req, res) => {
    if (req.url === `/v1/libraries/${first}/session` && req.headers.authorization === "Bearer " + slow.token) {
      entered.resolve();
      await release.promise;
    }
    if (!res.destroyed) serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  let context;
  t.after(async () => {
    release.resolve();
    await context?.close();
    await server.shutdown();
    await Promise.all([before.close(), after.close()]);
    await rm(root, {recursive: true, force: true});
  });
  const extension = fileURLToPath(new URL("./", import.meta.url));
  context = await chromium.launchPersistentContext(join(root, "profile"), {channel: "chromium",
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension]});
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", {timeout: 10000});
  const url = "chrome-extension://" + new URL(worker.url()).hostname + "/settings.html";
  const left = context.pages()[0], right = await context.newPage();
  left.setDefaultTimeout(5500);
  right.setDefaultTimeout(5500);
  async function connect(page, scope, token) {
    await page.getByLabel("Server origin").fill(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Browser capture token").fill(token);
    await page.getByRole("button", {name: "Connect library"}).click();
  }
  await left.goto(url);
  await connect(left, first, original.token);
  await left.getByText("Connected.", {exact: false}).waitFor();
  await left.evaluate(async () => {
    const {connection} = await chrome.storage.local.get("connection");
    delete connection.generation;
    await chrome.storage.local.set({connection});
  });
  await right.goto(url);

  await connect(left, first, slow.token);
  await entered.promise;
  await connect(right, second, alternate.token);
  await right.waitForFunction(() => document.getElementById("token").value === "");
  release.resolve();
  await left.waitForFunction(() => !document.querySelector("form button").disabled);
  assert.equal(await left.evaluate(async () => (await chrome.storage.local.get("connection")).connection.library), second);
  assert.equal(await left.getByLabel("Library ID").inputValue(), first);
  assert.equal(await left.getByLabel("Browser capture token").inputValue(), slow.token);
  await left.getByText("The active connection changed in another settings tab.", {exact: true}).waitFor();
  await left.getByText("Active library " + second + " at " + origin, {exact: true}).waitFor();

  await right.getByRole("button", {name: "Disconnect", exact: true}).click();
  await left.getByRole("button", {name: "Disconnect", exact: true}).waitFor({state: "hidden"});
  await left.getByText("Disconnected", {exact: true}).waitFor();
  await connect(right, second, alternate.token);
  await right.getByText("Connected.", {exact: false}).waitFor();
  const parked = await left.evaluate(async original => {
    const {captureDestination} = await import("./capture-queue.mjs");
    const {getCapture, stageCapture} = await import("./capture-store.mjs");
    const {connection} = await chrome.storage.local.get("connection");
    const {scope} = await captureDestination(connection);
    const draft = {scope, id: crypto.randomUUID(), createdAt: Date.now(), retryAt: Date.now() + 60_000,
      reference: {title: "Captured after a library switch", type: "report", URL: "https://example.org/report"}};
    await stageCapture(draft);
    const stale = await captureDestination(original);
    const legacyRetry = await chrome.runtime.sendMessage({type: "retry-captures"});
    if (!legacyRetry?.error) throw new Error("An unscoped retry was accepted");
    await chrome.runtime.sendMessage({type: "retry-captures", scope: stale.scope});
    return Boolean(await getCapture(scope, draft.id));
  }, {origin, library: first, token: original.token});
  assert.equal(parked, true);
  await right.getByRole("button", {name: "Retry connected library"}).click();
  await right.getByText("Pending captures synced.", {exact: true}).waitFor();
  assert.deepEqual((await before.list(null, "")).items, []);
  assert.deepEqual((await after.list(null, "")).items.map(({title}) => title), ["Captured after a library switch"]);
});
