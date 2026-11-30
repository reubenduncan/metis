import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {chromium} from "playwright";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

test("researcher can create, search, edit and cite through the web client", {timeout: 60000}, async t => {
  const scope = randomUUID(), token = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token, undefined, null, async params => {
    assert.equal(params.get("doi"), "10.5555/browser.fixture");
    return {source: "crossref", results: [{
      data: {title: "Discovered publication", type: "article-journal", DOI: "10.5555/browser.fixture",
        URL: "https://doi.org/10.5555/browser.fixture"},
      evidence: {provider: "Crossref", url: "https://api.crossref.org/works/10.5555%2Fbrowser.fixture"}
    }]};
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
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
    await page.getByRole("button", {name: "Team access"}).click();
    await page.getByLabel("Credential label").fill("Field reviewer");
    await page.getByLabel("Role", {exact: true}).selectOption("editor");
    await page.getByRole("button", {name: "Create credential"}).click();
    const issued = page.getByLabel("Copy this token now");
    await issued.waitFor();
    const peerToken = await issued.inputValue();
    assert.match(peerToken, /^[0-9a-f]{64}$/);
    await page.getByRole("button", {name: "Close", exact: true}).click();
    const peer = await browser.newPage();
    await peer.goto(page.url());
    await peer.getByLabel("Library ID").fill(scope);
    await peer.getByLabel("Access token").fill(peerToken);
    await peer.getByRole("button", {name: "Open library"}).click();
    await peer.getByRole("button", {name: "Coastal Ecology Revised"}).click();
    await peer.getByText("Connected", {exact: true}).waitFor();
    await page.getByLabel("Shared note").fill("Check the field measurements.");
    await peer.waitForFunction(() => document.querySelector("#note").value === "Check the field measurements.");
    await peer.getByLabel("Shared note").fill("Checked both field measurements.");
    await page.waitForFunction(() => document.querySelector("#note").value === "Checked both field measurements.");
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

    await page.getByRole("button", {name: "Team access"}).click();
    assert.ok(await issued.isHidden());
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", {name: "Revoke Field reviewer"}).click();
    await page.getByText("Field reviewer · editor · Revoked").waitFor();
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await peer.getByText("Sync rejected. Local edits are retained.").waitFor();
    assert.equal(await peer.getByLabel("Shared note").inputValue(), "Checked both field measurements.");
    await peer.close();
    await page.getByRole("button", {name: "Discover sources", exact: true}).click();
    await page.getByLabel("DOI or bibliographic query").fill("10.5555/browser.fixture");
    await page.getByRole("button", {name: "Search Crossref"}).click();
    await page.getByRole("link", {name: "Discovered publication"}).waitFor();
    await page.getByRole("button", {name: "Save to library"}).click();
    await page.getByRole("button", {name: "Saved", exact: true}).waitFor();
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await page.getByLabel("Search titles").fill("Discovered publication");
    await page.getByRole("button", {name: "Discovered publication", exact: true}).waitFor();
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

test("metadata staged offline survives a browser restart, an ambiguous response and a conflict", {timeout: 60000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-offline-"));
  const scope = randomUUID(), token = randomUUID(), id = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  await db.put(id, randomUUID(), 0, {type: "book", title: "Shared library reference"});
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

  await context.setOffline(true);
  await title(second).fill("Another offline draft");
  await second.getByRole("button", {name: "Save reference"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor();
  await db.patch(id, randomUUID(), 3, {title: "Concurrent server title"});
  await context.setOffline(false);
  await second.getByText("These fields changed while you were editing.").waitFor();
  assert.match(await second.locator("#conflictFields").innerText(), /Concurrent server title.*Another offline draft/);
  await signIn(second);
  await second.getByRole("button", {name: "Open draft"}).click();
  assert.equal(await title(second).inputValue(), "Another offline draft");
  await second.getByRole("button", {name: "Use my values"}).click();
  await second.getByRole("heading", {name: "Pending reference edits"}).waitFor({state: "hidden"});
  assert.equal((await db.get(id)).data.title, "Another offline draft");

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
