import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {_electron} from "playwright";

test("a fresh desktop profile reads, annotates and extracts PDF text locally", {timeout: 180000}, async () => {
  const profile = await mkdtemp(join(tmpdir(), "metis-window-test-"));
  async function launch() {
    const executablePath = process.env.METIS_PACKAGED_APP;
    const args = executablePath ? [] : [fileURLToPath(new URL("./main.mjs", import.meta.url))];
    if (process.env.METIS_TEST_NO_SANDBOX === "1") args.unshift("--no-sandbox");
    const env = {...process.env, METIS_DESKTOP_PROFILE: profile};
    if (executablePath) {
      for (const name of ["METIS_MYSQL_HOME", "METIS_MYSQLD", "METIS_MYSQL_MESSAGES"]) delete env[name];
    }
    return _electron.launch({args, executablePath, env});
  }
  let app;
  try {
    app = await launch();
    let window = await app.firstWindow();
    let externalRequests = 0;
    async function blockExternal(page) {
      await page.route("**/*", route => {
        if (new URL(route.request().url()).hostname === "127.0.0.1") return route.continue();
        externalRequests++;
        return route.abort("internetdisconnected");
      });
    }
    await blockExternal(window);
    await window.getByRole("button", {name: "Add reference"}).click();
    await window.getByLabel("Title", {exact: true}).fill("Desktop persistence");
    await window.getByRole("button", {name: "Save reference"}).click();
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).waitFor();
    const pdf = new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url);
    await window.getByLabel("PDF file").waitFor({state: "visible"});
    await window.getByLabel("PDF file").setInputFiles(fileURLToPath(pdf));
    await window.getByRole("button", {name: "Attach PDF", exact: true}).click();
    await window.getByRole("button", {name: "Read wonderland_short.pdf", exact: true}).click();
    await window.locator("#readerSheet").waitFor({state: "visible"});
    await window.getByRole("button", {name: "Next page"}).click();
    await window.getByRole("button", {name: "Add page note"}).click();
    assert.equal(await window.getByLabel("Page", {exact: true}).inputValue(), "2");
    await window.getByLabel("Comment", {exact: true}).fill("Saved locally on page two");
    await window.getByRole("button", {name: "Save annotation"}).click();
    await window.getByText("Saved locally on page two", {exact: true}).waitFor();
    await window.getByRole("button", {name: "Close reader"}).click();
    await app.close();
    app = null;
    if (process.platform === "win32" && process.env.METIS_TEST_INSTALLER) {
      execFileSync(process.env.METIS_TEST_INSTALLER, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], {timeout: 90000});
    }
    app = await launch();
    window = await app.firstWindow();
    await blockExternal(window);
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).click();
    await window.getByLabel("Title", {exact: true}).waitFor({state: "visible"});
    assert.equal(await window.getByLabel("Title", {exact: true}).inputValue(), "Desktop persistence");
    await window.getByRole("button", {name: "Read wonderland_short.pdf", exact: true}).click();
    await window.locator("#readerSheet").waitFor({state: "visible"});
    assert.equal(await window.getByText("Saved locally on page two", {exact: true}).count(), 0);
    await window.getByRole("button", {name: "Next page"}).click();
    await window.getByText("Saved locally on page two", {exact: true}).waitFor();
    await window.getByRole("button", {name: "Close reader"}).click();
    const scan = new URL("../fixtures/mixed-scan.pdf", import.meta.url);
    await window.getByLabel("PDF file").setInputFiles(fileURLToPath(scan));
    await window.getByRole("button", {name: "Attach PDF", exact: true}).click();
    await window.getByRole("button", {name: "Read mixed-scan.pdf", exact: true}).waitFor();
    await window.locator("#researchFile").selectOption({label: "mixed-scan.pdf"});
    await window.locator("#researchMode").selectOption("extract");
    await window.getByRole("button", {name: "Extract text", exact: true}).click();
    await window.getByText("2 of 2 pages with text", {exact: true}).waitFor();
    await window.getByText(/Scanned evidence confirms the archive opened in 1974/).waitFor();
    await window.getByRole("button", {name: "Read PDF page 2", exact: true}).click();
    await window.waitForFunction(() => document.getElementById("readerPage").value === "2");
    await window.getByRole("button", {name: "Close reader"}).click();
    await window.getByLabel("Search in").selectOption("pdf");
    await window.getByLabel("Search PDF text").fill("archive 1974");
    await window.getByRole("button", {name: "Desktop persistence · page 2", exact: true}).click();
    await window.waitForFunction(() => document.getElementById("readerPage").value === "2");
    assert.equal(externalRequests, 0);
  } finally {
    if (app) await app.close();
    await rm(profile, {recursive: true, force: true});
  }
});
