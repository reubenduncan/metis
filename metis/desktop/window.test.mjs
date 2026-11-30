import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {_electron} from "playwright";

test("a fresh desktop profile opens directly into its private library and survives a relaunch", {timeout: 120000}, async () => {
  const profile = await mkdtemp(join(tmpdir(), "metis-window-test-"));
  async function launch() {
    const executablePath = process.env.METIS_PACKAGED_APP;
    const args = executablePath ? [] : [fileURLToPath(new URL("./main.mjs", import.meta.url))];
    if (process.env.METIS_TEST_NO_SANDBOX === "1") args.unshift("--no-sandbox");
    return _electron.launch({args, executablePath, env: {...process.env, METIS_DESKTOP_PROFILE: profile}});
  }
  let app;
  try {
    app = await launch();
    let window = await app.firstWindow();
    await window.getByRole("button", {name: "Add reference"}).click();
    await window.getByLabel("Title", {exact: true}).fill("Desktop persistence");
    await window.getByRole("button", {name: "Save reference"}).click();
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).waitFor();
    await app.close();
    app = await launch();
    window = await app.firstWindow();
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).click();
    await window.getByLabel("Title", {exact: true}).waitFor({state: "visible"});
    assert.equal(await window.getByLabel("Title", {exact: true}).inputValue(), "Desktop persistence");
  } finally {
    if (app) await app.close();
    await rm(profile, {recursive: true, force: true});
  }
});
