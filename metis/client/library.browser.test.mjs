import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {chromium} from "playwright";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

test("researcher can create, search, edit and cite through the web client", {timeout: 60000}, async t => {
  const scope = randomUUID(), token = randomUUID();
  const db = await openLibrary(process.env.DATABASE_URL, scope);
  const server = api(db, scope, token);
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
    const peer = await browser.newPage();
    await peer.goto(page.url());
    await peer.getByLabel("Library ID").fill(scope);
    await peer.getByLabel("Access token").fill(token);
    await peer.getByRole("button", {name: "Open library"}).click();
    await peer.getByRole("button", {name: "Coastal Ecology Revised"}).click();
    await peer.getByText("Connected", {exact: true}).waitFor();
    await page.getByLabel("Shared note").fill("Check the field measurements.");
    await peer.waitForFunction(() => document.querySelector("#note").value === "Check the field measurements.");
    await peer.getByLabel("Shared note").fill("Checked both field measurements.");
    await page.waitForFunction(() => document.querySelector("#note").value === "Checked both field measurements.");
    await peer.close();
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
