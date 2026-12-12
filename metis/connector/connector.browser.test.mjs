import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import http from "node:http";
import {createHash, randomUUID} from "node:crypto";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {chromium} from "playwright";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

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
  const publisher = http.createServer(async (req, res) => {
    const route = new URL(req.url, "http://placeholder").pathname;
    if (route === "/web" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url = Buffer.concat(chunks).toString("utf8");
      translations.push(url);
      if (url !== external + "/translated") {
        res.writeHead(502);
        return res.end();
      }
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify([{key: "WP62MAR5", itemType: "report", title: "Report found by Zotero", url,
        creators: [{creatorType: "author", firstName: "Jen", lastName: "Rivera"}]},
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
    const field = route === "/art/19";
    const pdf = route === "/art/foreign" ? "http://localhost:" + publisher.address().port + "/outside.pdf"
      : field ? "field-19.pdf?download=1" : route === "/art/redirect" ? "/redirect.pdf" : "/private.pdf";
    res.setHeader("content-type", "text/html");
    res.setHeader("set-cookie", "publisher_session=example; Path=/; SameSite=Lax");
    res.end(`<!doctype html><title>Publisher</title>
      <base href="/">
      <link rel="canonical" href="${route}">
      <meta name="citation_title" content="${field ? "Field measurements" : "Different article"}">
      <meta name="citation_pdf_url" content="${pdf}">
      <meta name="citation_journal_title" content="Example Journal">
      <meta name="citation_author" content="A. First">
      <meta name="citation_author" content="B. Second">
      <meta name="citation_doi" content="10.5555/${field ? "FIELD19" : route.at(-1)}">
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
  const context = await chromium.launchPersistentContext("", {channel: "chromium",
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension]});
  try {
    const [running] = context.serviceWorkers();
    const worker = running ?? await context.waitForEvent("serviceworker", {timeout: 10000});
    const extensionId = new URL(worker.url()).hostname;
    const settings = context.pages()[0];
    await settings.goto("chrome-extension://" + extensionId + "/settings.html");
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
    let dropped = false;
    const pdfRoute = /\/capture\/[^/]+\/pdf\/[a-f0-9]{64}$/;
    await settings.route(pdfRoute, async route => {
      if (dropped) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      dropped = true;
      await route.abort("connectionreset");
    });
    const receipt = await capturePage();
    assert.equal(dropped, true);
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
    assert.equal(duplicate.pdf, "existing");
    assert.deepEqual(downloads, Array.from({length: 2}, () => ({cookie: undefined, authorization: undefined, referer: undefined})));
    const stored = await fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/blobs/" + sha256,
      {headers: {authorization: "Bearer " + owner}});
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
    await settings.waitForFunction(async ({origin, scope, owner}) => {
      const url = origin + "/v1/libraries/" + scope + "/search?q=archive+1974";
      const response = await fetch(url, {headers: {authorization: "Bearer " + owner}});
      return response.ok && (await response.json()).hits.some(hit => hit.page === 2 && hit.method === "ocr");
    }, {origin: "http://127.0.0.1:" + server.address().port, scope, owner});
    for (const path of ["/art/private", "/art/foreign", "/art/redirect"]) {
      const url = publisherOrigin + path;
      await source.goto(url);
      const partial = await capturePage(url);
      assert.equal(partial.pdf, "unavailable");
      assert.equal((await db.get(partial.id)).data.attachments, undefined);
    }
    assert.equal(untrustedPdfRequests, 0);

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

    await context.route(external + "/**", route => new URL(route.request().url()).pathname === "/translated.pdf"
      ? route.fulfill({contentType: "application/pdf", body: bytes})
      : route.fulfill({contentType: "text/html", body: "<!doctype html><title>Fallback title from the page</title>"}));
    const translatedPage = external + "/translated?utm_source=test#details";
    await source.goto(translatedPage);
    const translated = await capturePage(translatedPage);
    assert.equal(translated.pdf, "attached");
    const translatedRecord = (await db.get(translated.id)).data;
    assert.equal(translatedRecord.title, "Report found by Zotero");
    assert.deepEqual(translatedRecord.author, [{given: "Jen", family: "Rivera"}]);
    assert.equal(translatedRecord.attachments[0].sha256, sha256);
    await source.goto(external + "/unavailable");
    const fallback = await capturePage(external + "/unavailable");
    assert.equal((await db.get(fallback.id)).data.title, "Fallback title from the page");
    assert.deepEqual(translations, [external + "/translated", external + "/unavailable"]);
    await settings.getByRole("button", {name: "Disconnect"}).click();
    assert.equal(await settings.evaluate(() => chrome.storage.local.get("connection").then(value => Object.hasOwn(value, "connection"))), false);
  } finally { await context.close(); }
});
