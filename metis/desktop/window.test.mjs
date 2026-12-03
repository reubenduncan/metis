import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {_electron} from "playwright";

async function launchDesktop(profile, executablePath = process.env.METIS_PACKAGED_APP) {
  const args = executablePath ? [] : [fileURLToPath(new URL("./main.mjs", import.meta.url))];
  if (process.env.METIS_TEST_NO_SANDBOX === "1") args.unshift("--no-sandbox");
  const env = {...process.env, METIS_DESKTOP_PROFILE: profile};
  if (executablePath) {
    for (const name of ["METIS_MYSQL_HOME", "METIS_MYSQLD", "METIS_MYSQL_MESSAGES"]) delete env[name];
  }
  return _electron.launch({args, executablePath, env});
}

test("a fresh desktop profile reads, annotates and extracts PDF text locally", {timeout: 180000}, async () => {
  const profile = await mkdtemp(join(tmpdir(), "metis-window-test-"));
  const previousApp = process.env.METIS_TEST_PREVIOUS_APP;
  const settings = async () => JSON.parse(await readFile(join(profile, "settings.json"), "utf8"));
  const launch = executable => launchDesktop(profile, executable);
  let app;
  try {
    app = await launch(previousApp);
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
    await window.getByLabel("Shared note", {exact: true}).fill("A note saved through the private library");
    await window.getByText("Note synced", {exact: true}).waitFor();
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
    const original = await settings();
    if (previousApp) assert.equal(typeof original.token, "string");
    await app.close();
    app = null;
    if (process.platform === "win32" && process.env.METIS_TEST_INSTALLER) {
      execFileSync(process.env.METIS_TEST_INSTALLER, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], {timeout: 90000});
    }
    app = await launch();
    window = await app.firstWindow();
    const reopened = await settings();
    assert.equal(reopened.library, original.library);
    if (process.platform !== "linux" || process.env.METIS_TEST_PROTECTED_CREDENTIALS === "1") {
      assert.equal(reopened.protectedCredentials?.version, 1);
      assert.ok(["token", "password", "admin"].every(field => !Object.hasOwn(reopened, field)));
    } else if (process.env.METIS_TEST_PROTECTED_CREDENTIALS === "0") {
      assert.ok(!Object.hasOwn(reopened, "protectedCredentials"));
    }
    await blockExternal(window);
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).click();
    await window.getByLabel("Title", {exact: true}).waitFor({state: "visible"});
    assert.equal(await window.getByLabel("Title", {exact: true}).inputValue(), "Desktop persistence");
    await window.waitForFunction(() => document.getElementById("note").value === "A note saved through the private library");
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
    await window.getByRole("button", {name: "Research workspace", exact: true}).click();
    const workspace = window.getByRole("dialog", {name: "Research workspace"});
    await workspace.getByRole("button", {name: "Extract text · Desktop persistence"}).click();
    await workspace.getByText(/Scanned evidence confirms the archive opened in 1974/).waitFor();
    await workspace.getByRole("button", {name: "Close", exact: true}).click();
    await window.getByLabel("Search in").selectOption("pdf");
    await window.getByLabel("Search PDF text").fill("archive 1974");
    await window.getByRole("button", {name: "Desktop persistence · page 2", exact: true}).click();
    await window.waitForFunction(() => document.getElementById("readerPage").value === "2");
    assert.equal(externalRequests, 0);
    if (previousApp) {
      await app.close();
      app = null;
      app = await launch();
      const restarted = await app.firstWindow();
      await restarted.getByRole("button", {name: "Desktop persistence", exact: true}).waitFor();
      assert.equal((await settings()).library, original.library);
    }
  } finally {
    if (app) await app.close();
    await rm(profile, {recursive: true, force: true});
  }
});

test("the desktop File menu restores an archive into a new local profile", {timeout: 120000}, async () => {
  const root = await mkdtemp(join(tmpdir(), "metis-window-archive-"));
  const source = join(root, "source"), destination = join(root, "destination");
  await Promise.all([mkdir(source), mkdir(destination)]);
  const settings = async profile => JSON.parse(await readFile(join(profile, "settings.json"), "utf8"));
  let app;
  try {
    app = await launchDesktop(source);
    const first = await app.firstWindow();
    await first.getByRole("button", {name: "Add reference"}).click();
    await first.getByLabel("Title", {exact: true}).fill("Reference moved from another desktop");
    await first.getByRole("button", {name: "Save reference"}).click();
    await first.getByRole("button", {name: "Reference moved from another desktop", exact: true}).waitFor();
    const archive = await app.evaluate(({dialog, Menu}, parent) => new Promise((resolve, reject) => {
      dialog.showOpenDialog = async () => ({filePaths: [parent]});
      dialog.showMessageBox = async (_window, options) => { resolve(options.detail); return {response: 0}; };
      dialog.showErrorBox = (_title, message) => reject(new Error(message));
      Menu.getApplicationMenu().getMenuItemById("backup-library").click();
    }), root);
    const sourceId = (await settings(source)).library;
    const manifest = JSON.parse(await readFile(join(archive, "manifest.json"), "utf8"));
    assert.equal(manifest.scope, sourceId);
    await app.close();
    app = null;

    app = await launchDesktop(destination);
    const empty = await app.firstWindow();
    await empty.getByRole("button", {name: "Add reference"}).waitFor();
    const before = await settings(destination);
    assert.notEqual(before.library, sourceId);
    const exited = app.waitForEvent("close", {timeout: 30000});
    await app.evaluate(({app, dialog, Menu}, path) => {
      dialog.showOpenDialog = async () => ({filePaths: [path]});
      dialog.showMessageBox = async () => ({response: 0});
      app.relaunch = () => {};
      Menu.getApplicationMenu().getMenuItemById("restore-library").click();
    }, archive);
    await exited;
    app = null;

    app = await launchDesktop(destination);
    const restored = await app.firstWindow();
    await restored.getByRole("button", {name: "Reference moved from another desktop", exact: true}).waitFor();
    const after = await settings(destination);
    assert.equal(after.library, sourceId);
    if (before.protectedCredentials) {
      assert.equal(after.protectedCredentials.version, 1);
      assert.notEqual(after.protectedCredentials.ciphertext, before.protectedCredentials.ciphertext);
    } else assert.equal(after.token, before.token);
  } finally {
    if (app) await app.close();
    await rm(root, {recursive: true, force: true});
  }
});
