import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import http from "node:http";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

test("Chromium extension pairs with Metis and saves publisher metadata from a real page", {timeout: 30000}, async t => {
  const scope = randomUUID(), owner = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const member = await db.members.issue({name: "Browser", role: "capture"});
  const server = api(db, scope, owner);
  const publisher = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Publisher</title>
      <link rel="canonical" href="/art/19">
      <meta name="citation_title" content="Field measurements">
      <meta name="citation_journal_title" content="Example Journal">
      <meta name="citation_author" content="A. First">
      <meta name="citation_author" content="B. Second">
      <meta name="citation_doi" content="10.5555/FIELD19">
      <meta name="citation_publication_date" content="2021-08-31">
      <meta name="citation_firstpage" content="102">
      <meta name="citation_lastpage" content="111">`);
  });
  server.listen(0, "127.0.0.1");
  publisher.listen(0, "127.0.0.1");
  await Promise.all([once(server, "listening"), once(publisher, "listening")]);
  t.after(async () => {
    await server.shutdown();
    await new Promise(resolve => publisher.close(resolve));
    await db.close();
  });
  const extension = fileURLToPath(new URL("./", import.meta.url));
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
    const articleUrl = "http://127.0.0.1:" + publisher.address().port + "/art/19?campaign=1";
    await source.goto(articleUrl);
    const capturePage = () => settings.evaluate(async url => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(entry => entry.url === url);
      const {connection} = await chrome.storage.local.get("connection");
      const {captureTab} = await import("./capture-tab.mjs");
      return captureTab(tab, connection);
    }, articleUrl);
    const receipt = await capturePage();
    assert.equal(receipt.created, true);
    assert.deepEqual((await db.get(receipt.id)).data, {
      id: receipt.id, type: "article-journal", title: "Field measurements",
      URL: "http://127.0.0.1:" + publisher.address().port + "/art/19",
      DOI: "10.5555/field19", "container-title": "Example Journal", page: "102-111",
      author: [{literal: "A. First"}, {literal: "B. Second"}], issued: {"date-parts": [[2021, 8, 31]]}
    });
    const duplicate = await capturePage();
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.id, receipt.id);
    await settings.getByRole("button", {name: "Disconnect"}).click();
    assert.equal(await settings.evaluate(() => chrome.storage.local.get("connection").then(value => Object.hasOwn(value, "connection"))), false);
  } finally { await context.close(); }
});
