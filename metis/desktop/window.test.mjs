import test from "node:test";
import assert from "node:assert/strict";
import {execFile, execFileSync} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {EventEmitter, once} from "node:events";
import {access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {_electron} from "playwright";
import semver from "semver";
import {desktopReferenceLinkUrl} from "../client/reference-links.mjs";
import {nativeUpgrade, persistenceTest} from "./native-upgrade.mjs";
import {installedDesktopPayload, verifyDesktopPayload} from "./package-payload.mjs";

const exec = promisify(execFile);

test("desktop imports a Zotero copy and repairs moved files using the same reference ID", {timeout: 120000}, async () => {
  const root = await mkdtemp(join(tmpdir(), "metis-window-zotero-"));
  const profile = join(root, "desktop"), original = join(root, "Zotero copy"), moved = join(root, "Moved copy");
  const source = join(original, "zotero.sqlite"), relocated = join(moved, "zotero.sqlite");
  const linked = join(root, "Copied papers");
  const fixture = fileURLToPath(new URL("../importers/test_profile.py", import.meta.url));
  let app;
  try {
    await Promise.all([mkdir(original), mkdir(linked)]);
    await exec("uv", ["run", "--no-project", "--managed-python", "--python", "3.13", "--", "python", fixture, source, "--linked"]);
    const originalBytes = await readFile(source);
    const managed = await readFile(join(original, "storage", "FILE0001", "example.pdf"));
    const shifted = Buffer.concat([managed, Buffer.from("\n% Relocated Zotero PDF\n")]);
    await writeFile(join(linked, "Windows.pdf"), shifted);
    await cp(original, moved, {recursive: true});
    app = await launchDesktop(profile);
    const page = await app.firstWindow();
    await page.getByRole("button", {name: "Add reference"}).waitFor();
    const {library, token} = await page.evaluate(() => window.metisDesktop.session());
    const libraryAPI = new URL(page.url()).origin + "/v1/libraries/" + library;
    const request = async (path, options = {}) => {
      const response = await fetch(libraryAPI + path, {...options, headers: {authorization: "Bearer " + token, ...options.headers}});
      assert.ok(response.ok, "Library API returned " + response.status);
      return response;
    };
    await app.evaluate(({Menu}) => Menu.getApplicationMenu().getMenuItemById("import-zotero").click());
    const dialog = page.getByRole("dialog", {name: "Import Zotero library"});
    const nextPath = path => app.evaluate(({dialog}, selected) => {
      dialog.showOpenDialog = async () => ({canceled: false, filePaths: [selected]});
    }, path);
    async function chooseSource(path) {
      await nextPath(path);
      await dialog.getByRole("button", {name: "Choose Zotero database"}).click();
      await dialog.getByText(await realpath(path), {exact: true}).waitFor();
    }
    await chooseSource(source);
    await dialog.getByText("Profile identity and linked files", {exact: true}).click();
    const sourceId = await dialog.getByLabel("Source profile UUID").inputValue();
    assert.match(sourceId, /^[a-f0-9-]{36}$/);
    await dialog.getByRole("button", {name: "Preview import"}).click();
    await dialog.getByRole("status").getByText(/1 reference ready/).waitFor();
    assert.deepEqual((await (await request("/items")).json()).items, []);
    await dialog.getByRole("button", {name: "Import library", exact: true}).click();
    await dialog.getByRole("status").getByText(/1 reference processed.*1 shared PDF annotation.*0 failed/).waitFor();
    const {items: [first]} = await (await request("/items")).json();
    const recordPath = "/items/" + first.id;
    const {data: metadata} = await (await request(recordPath)).json();
    assert.equal(metadata.zotero.origin, sourceId);
    assert.equal(metadata.zotero.notes[0].text, "First & second\nConclusion");
    assert.equal(metadata.attachments.find(file => file.key === "FILE0001").annotations[0].comment, "Field remark");
    assert.equal(metadata.attachments.find(file => file.key === "ABS00001").status, "requires relink");
    await request(recordPath, {method: "PATCH", headers: {"content-type": "application/json", "idempotency-key": randomUUID()},
      body: JSON.stringify({baseRevision: first.revision, fields: {title: "Curated local title"}})});

    await chooseSource(relocated);
    await dialog.getByLabel("Source profile UUID").fill(sourceId);
    await dialog.getByRole("button", {name: "Add folder mapping"}).click();
    await dialog.getByLabel("Recorded absolute folder").fill("D:\\Lab\\Papers");
    await nextPath(linked);
    await dialog.getByRole("button", {name: "Choose current folder"}).click();
    await dialog.getByText(linked, {exact: true}).waitFor();
    await dialog.getByRole("button", {name: "Import library", exact: true}).click();
    await dialog.getByRole("status").getByText(/1 reference processed.*2 shared PDF annotations.*0 failed/).waitFor();
    const {items} = await (await request("/items")).json();
    assert.deepEqual(items.map(({id, title}) => ({id, title})), [{id: first.id, title: "Curated local title"}]);
    const {data: repaired} = await (await request(recordPath)).json();
    const linkedFile = repaired.attachments.find(file => file.key === "ABS00001");
    assert.equal(linkedFile.name, "Windows.pdf");
    assert.equal(linkedFile.annotations[0].comment, "Keep this highlight");
    assert.deepEqual(Buffer.from(await (await request("/blobs/" + linkedFile.sha256)).arrayBuffer()), shifted);
    assert.deepEqual(await readFile(source), originalBytes);
    await dialog.getByRole("button", {name: "Close", exact: true}).click();
    await page.getByRole("button", {name: "Open reference link"}).click();
    const link = page.getByRole("dialog", {name: "Reference link"});
    await link.getByLabel("Link", {exact: true}).fill("zotero://open-pdf/library/items/ABS00001?page=1&annotation=MARK0002");
    await link.getByRole("button", {name: "Open in this library"}).click();
    await page.locator("#annotationList").getByText("Keep this highlight", {exact: true}).waitFor();
    await page.locator("#annotationList [aria-current='true']").getByText("Keep this highlight", {exact: true}).waitFor();
    await page.locator("#readerHighlights span").waitFor();

    await app.close();
    app = null;
    app = await launchDesktop(profile);
    const reopened = await app.firstWindow();
    await reopened.getByRole("button", {name: "Curated local title", exact: true}).waitFor();
    await app.evaluate(({Menu}) => Menu.getApplicationMenu().getMenuItemById("import-zotero").click());
    await nextPath(relocated);
    const settings = reopened.getByRole("dialog", {name: "Import Zotero library"});
    await settings.getByRole("button", {name: "Choose Zotero database"}).click();
    await settings.getByText(await realpath(relocated), {exact: true}).waitFor();
    await settings.getByText("Profile identity and linked files", {exact: true}).click();
    assert.equal(await settings.getByLabel("Source profile UUID").inputValue(), sourceId);
  } finally {
    await app?.close();
    await rm(root, {recursive: true, force: true});
  }
});

async function launchDesktop(profile, executablePath = process.env.METIS_PACKAGED_APP, launchArguments = []) {
  const args = executablePath ? [] : [fileURLToPath(new URL("./main.mjs", import.meta.url))];
  if (process.env.METIS_TEST_NO_SANDBOX === "1") args.unshift("--no-sandbox");
  args.push(...launchArguments);
  const env = {...process.env, METIS_DESKTOP_PROFILE: profile};
  if (executablePath) {
    for (const name of ["METIS_MYSQL_HOME", "METIS_MYSQLD", "METIS_MYSQL_MESSAGES"]) delete env[name];
  }
  return _electron.launch({args, executablePath, env});
}

async function openPackagedReferenceLink(executable, profile, url) {
  const env = {...process.env, METIS_DESKTOP_PROFILE: profile};
  const options = {env, timeout: 10000, windowsHide: true};
  if (process.platform === "darwin") {
    const contents = dirname(dirname(executable));
    const {stdout} = await exec("plutil", ["-extract", "CFBundleURLTypes", "json", "-o", "-", join(contents, "Info.plist")], options);
    assert.ok(JSON.parse(stdout).some(type => type.CFBundleURLSchemes?.includes("metis")), "The installed bundle must register metis links");
    return exec("open", ["-a", dirname(contents), url], options);
  }
  if (process.platform === "win32") {
    const scheme = "HKCU\\Software\\Classes\\metis";
    await exec("reg.exe", ["query", scheme, "/v", "URL Protocol"], options);
    const {stdout} = await exec("reg.exe", ["query", scheme + "\\shell\\open\\command", "/ve"], options);
    const command = stdout.match(/\bREG_SZ[^\S\r\n]+([^\r\n]+)/)?.[1].trim();
    assert.equal(command, `"${resolve(executable)}" -- "%1"`, "The installed handler must open this copy of Metis");
    return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:METIS_TEST_REFERENCE_LINK"],
    {...options, env: {...env, METIS_TEST_REFERENCE_LINK: url}});
  }
  const entry = process.env.METIS_TEST_DESKTOP_ENTRY;
  if (entry) return exec("gio", ["launch", entry, url], options);
  const flags = process.env.METIS_TEST_NO_SANDBOX === "1" ? ["--no-sandbox"] : [];
  return exec(executable, [...flags, "--", url], options);
}

test("packaged desktop imports a PDF and opens its links after restart", {
  skip: !process.env.METIS_PACKAGED_APP && "Requires packaged Metis", timeout: 90000
}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-desktop-reference-link-"));
  const executable = process.env.METIS_PACKAGED_APP;
  let app;
  t.after(async () => { await app?.close(); await rm(profile, {recursive: true, force: true}); });
  app = await launchDesktop(profile);
  let page = await app.firstWindow();
  await page.getByRole("heading", {name: "Library", exact: true}).waitFor();
  const {library, token} = await page.evaluate(() => window.metisDesktop.session());
  const origin = new URL(page.url()).origin;
  const doi = "10.5100/linked-field-notes";
  const bytes = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const attachment = createHash("sha256").update(bytes).digest("hex");
  const items = origin + "/v1/libraries/" + library + "/items/";
  const send = (url, body, type, method = "PUT") => fetch(url, {method, body, headers: {authorization: "Bearer " + token,
    "content-type": type, "idempotency-key": randomUUID()}});
  await page.getByRole("button", {name: "Import PDF", exact: true}).click();
  const importer = page.getByRole("dialog", {name: "Import PDF", exact: true});
  await importer.getByLabel("PDF to import").setInputFiles({name: "Linked field notes.pdf", mimeType: "application/pdf", buffer: bytes});
  const [uploaded] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "PUT" && new URL(response.url()).pathname.includes("/pdf-imports/")),
    importer.getByRole("button", {name: "Create reference", exact: true}).click()
  ]);
  assert.equal(uploaded.status(), 201);
  const {id: reference, revision: importedRevision, sha256, attached} = await uploaded.json();
  assert.deepEqual({importedRevision, sha256, attached}, {importedRevision: 1, sha256: attachment, attached: true});
  await page.getByRole("button", {name: "Read Linked field notes.pdf", exact: true}).waitFor();
  const path = items + reference;
  const identified = await send(path, JSON.stringify({baseRevision: importedRevision, fields: {type: "book", DOI: doi}}), "application/json", "PATCH");
  assert.equal(identified.status, 200);
  const {revision} = await identified.json();
  const annotation = randomUUID();
  const comment = "Open the linked note on page two";
  assert.equal((await send(path + "/annotations/" + annotation, JSON.stringify({baseRevision: 0, attachment, page: 2,
    kind: "page-note", comment}), "application/json")).status, 200);
  const link = desktopReferenceLinkUrl({library, reference, attachment, page: 2, doi});
  const annotationLink = desktopReferenceLinkUrl({library, reference, attachment, page: 2, annotation});
  const invoke = url => openPackagedReferenceLink(executable, profile, url);
  await invoke(desktopReferenceLinkUrl({library, reference, origin: "https://elsewhere.invalid"}));
  await page.getByText("Open the linked library from Library connection to view this reference.", {exact: true}).waitFor();
  assert.equal(await page.locator("#readerDialog").isVisible(), false);
  await page.getByRole("button", {name: "Library connection", exact: true}).click();
  const connection = page.getByRole("dialog", {name: "Connect to a shared library"});
  assert.equal(await connection.getByLabel("Server address").inputValue(), "https://elsewhere.invalid");
  assert.equal(await connection.getByLabel("Shared library access token").inputValue(), "");
  await connection.getByRole("button", {name: "Close", exact: true}).click();
  await invoke(link);
  const verify = async () => {
    await page.locator("#readerSheet").waitFor({state: "visible"});
    assert.equal(await page.getByLabel("Page", {exact: true}).inputValue(), "2");
    assert.equal(await page.getByRole("heading", {name: "Linked field notes", exact: true}).count(), 1);
    assert.equal(new URL(page.url()).origin, origin);
  };
  await verify();
  assert.equal(app.windows().length, 1);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
    value: {writeText: async value => { globalThis.metisCopiedLink = value; }}}));
  await page.getByRole("button", {name: "Copy PDF page link", exact: true}).click();
  assert.equal(await page.evaluate(() => globalThis.metisCopiedLink), link);
  await page.getByRole("button", {name: "Copy annotation link", exact: true}).click();
  assert.equal(await page.evaluate(() => globalThis.metisCopiedLink), annotationLink);
  await invoke(annotationLink);
  await page.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true}).waitFor();
  await app.close();
  app = null;
  app = await launchDesktop(profile, executable, ["--", annotationLink]);
  page = await app.firstWindow();
  await verify();
  await page.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true}).waitFor();
  const foreign = randomUUID();
  const [resolved] = await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/items/${foreign}/link`)),
    invoke(desktopReferenceLinkUrl({library, reference: foreign, doi}))]);
  assert.deepEqual(await resolved.json(), {id: reference, matchedBy: "doi"});
  await page.locator("#readerDialog").waitFor({state: "hidden"});

  const retained = randomUUID();
  const retainedPath = items + retained;
  assert.equal((await send(retainedPath, JSON.stringify({baseRevision: 0, data: {type: "book", title: "Retained field notes"}}),
    "application/json")).status, 200);
  const retainedFile = await send(retainedPath + "/pdf/" + attachment, bytes, "application/pdf");
  assert.equal(retainedFile.status, 201);
  const detached = await send(path, JSON.stringify({baseRevision: revision, fields: {attachments: []}}), "application/json", "PATCH");
  assert.equal(detached.status, 200);
  assert.equal((await send(path + "/duplicate", JSON.stringify({baseRevision: (await detached.json()).revision,
    target: retained, targetRevision: (await retainedFile.json()).revision}), "application/json")).status, 200);
  await app.close();
  app = null;
  app = await launchDesktop(profile, executable, ["--", annotationLink]);
  page = await app.firstWindow();
  await verify();
  await page.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true}).waitFor();
});

test("the desktop opens versioned PubMed Central article links in the system browser", {timeout: 60000}, async () => {
  const profile = await mkdtemp(join(tmpdir(), "metis-window-pmc-"));
  let app;
  try {
    app = await launchDesktop(profile);
    const page = await app.firstWindow();
    await page.getByRole("button", {name: "Add reference"}).waitFor();
    const origin = page.url();
    const expected = "https://pmc.ncbi.nlm.nih.gov/articles/PMC10009416.1/";
    await app.evaluate(({shell}) => {
      globalThis.metisTestExternalUrls = [];
      shell.openExternal = async url => { globalThis.metisTestExternalUrls.push(url); };
    });
    const links = [["Lookalike host", expected.replace(".gov", ".gov.example.test")],
      ["Unexpected query", expected + "?url=other"], ["PMC article", expected]];
    await page.evaluate(entries => {
      for (const [name, url] of entries) {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = name;
        document.body.append(link);
      }
    }, links);
    for (const [name] of links) await page.getByRole("link", {name, exact: true}).click();
    assert.deepEqual(await app.evaluate(() => globalThis.metisTestExternalUrls), [expected]);
    assert.equal(page.url(), origin);
    assert.equal(app.windows().length, 1);
  } finally {
    await app?.close();
    await rm(profile, {recursive: true, force: true});
  }
});

const previousInstaller = process.env.METIS_TEST_PREVIOUS_INSTALLER;
test(persistenceTest, {timeout: previousInstaller ? 360000 : 180000}, async () => {
  const root = await mkdtemp(join(tmpdir(), "metis-window-test-"));
  const profile = join(root, "profile");
  const previousApp = process.env.METIS_TEST_PREVIOUS_APP;
  const upgrading = Boolean(previousInstaller || previousApp);
  const settings = async () => JSON.parse(await readFile(join(profile, "settings.json"), "utf8"));
  const launch = executable => launchDesktop(profile, executable);
  let app, upgrade, installed;
  try {
    await mkdir(profile);
    if (previousInstaller) upgrade = await nativeUpgrade(previousInstaller, process.env.METIS_TEST_INSTALLER, root);
    app = await launch(upgrade ? await upgrade.installPrevious() : previousApp);
    let window = await app.firstWindow();
    const initialVersion = upgrade && await app.evaluate(({app}) => app.getVersion());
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
    const savedReference = window.waitForResponse(response => response.request().method() === "PUT" &&
      /\/items\/[0-9a-f-]{36}$/.test(new URL(response.url()).pathname));
    await window.getByRole("button", {name: "Save reference"}).click();
    const saved = await savedReference;
    assert.equal(saved.status(), 200);
    const originalItem = new URL(saved.url()).pathname.split("/").at(-1);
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
    const comment = "Saved locally on page two";
    await window.getByLabel("Comment", {exact: true}).fill(comment);
    const saveAnnotation = window.waitForResponse(response => response.request().method() === "PUT" &&
      new URL(response.url()).pathname.includes(`/items/${originalItem}/annotations/`));
    await window.getByRole("button", {name: "Save annotation"}).click();
    const annotationResponse = await saveAnnotation;
    assert.equal(annotationResponse.status(), 200);
    const annotation = new URL(annotationResponse.url()).pathname.split("/").at(-1);
    assert.match(annotation, /^[a-f0-9-]{36}$/);
    await window.getByText(comment, {exact: true}).waitFor();
    await window.getByRole("button", {name: "Close reader"}).click();
    const original = await settings();
    const ownerToken = async page => (await page.evaluate(() => window.metisDesktop.session())).token;
    const originalToken = upgrading && await ownerToken(window);
    if (upgrading) assert.match(originalToken, /^[a-f0-9]{64}$/);
    if (upgrade) {
      assert.equal(original.protectedCredentials?.version, 1);
      assert.ok(["token", "password", "admin"].every(field => !Object.hasOwn(original, field)));
    }
    if (previousApp && !original.protectedCredentials) assert.ok(original.token === originalToken);
    await app.close();
    app = null;
    if (upgrade) installed = await upgrade.installCandidate();
    else if (process.platform === "win32" && process.env.METIS_TEST_INSTALLER) {
      const packaged = process.env.METIS_PACKAGED_APP;
      const obsolete = packaged && join(installedDesktopPayload(packaged), "metis", "service", "migrations", "999_retired_preview.cjs");
      if (obsolete) await writeFile(obsolete, 'throw new Error("The installer should remove obsolete migrations");\n');
      execFileSync(process.env.METIS_TEST_INSTALLER, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], {timeout: 90000});
      if (obsolete) await assert.rejects(access(obsolete), {code: "ENOENT"});
    }
    if (!upgrade && process.env.METIS_PACKAGED_APP) {
      await verifyDesktopPayload(installedDesktopPayload(process.env.METIS_PACKAGED_APP));
    }
    app = await launch(installed);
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
    const savedButton = window.getByRole("button", {name: "Desktop persistence", exact: true});
    await savedButton.waitFor();
    const candidateVersion = upgrade && await app.evaluate(({app}) => app.getVersion());
    if (upgrade) {
      const {version} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      assert.equal(candidateVersion, version, "Check out the source used to build the candidate");
      assert.ok(semver.gt(candidateVersion, initialVersion), "The candidate must be newer than the previous release");
    }
    if (upgrading) {
      assert.ok(await ownerToken(window) === originalToken, "The local API credential changed during the upgrade");
      const bytes = await readFile(pdf);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const libraryPath = `/v1/libraries/${original.library}`;
      const fetchLocal = path => fetch(new URL(libraryPath + path, window.url()), {headers: {authorization: "Bearer " + originalToken}});
      const [itemResponse, blobResponse] = await Promise.all([fetchLocal("/items/" + originalItem), fetchLocal("/blobs/" + hash)]);
      assert.equal(itemResponse.status, 200);
      assert.equal(blobResponse.status, 200);
      const item = await itemResponse.json();
      assert.ok(item.data.attachments.some(file => file.sha256 === hash));
      assert.deepEqual(Buffer.from(await blobResponse.arrayBuffer()), bytes);
      const candidate = installed ?? process.env.METIS_PACKAGED_APP;
      if (candidate) {
        await openPackagedReferenceLink(candidate, profile,
          desktopReferenceLinkUrl({library: original.library, reference: originalItem, attachment: hash, page: 2, annotation}));
        await window.locator("#annotationList [aria-current='true']").getByText(comment, {exact: true}).waitFor();
        assert.equal(await window.getByLabel("Page", {exact: true}).inputValue(), "2");
        assert.equal(app.windows().length, 1);
        await window.getByRole("button", {name: "Close reader"}).click();
      }
    }
    await savedButton.click();
    await window.getByLabel("Title", {exact: true}).waitFor({state: "visible"});
    assert.equal(await window.getByLabel("Title", {exact: true}).inputValue(), "Desktop persistence");
    await window.waitForFunction(() => document.getElementById("note").value === "A note saved through the private library");
    await window.getByRole("button", {name: "Team access"}).click();
    await window.getByText("Research policy", {exact: true}).click();
    await window.getByLabel("Inference provider").selectOption("disabled");
    await window.getByLabel("Daily inference request limit").fill("0");
    await window.getByRole("button", {name: "Save research policy"}).click();
    await window.getByText(/0 of 0 inference requests admitted today/).waitFor();
    await window.getByLabel("Credential label").fill("Desktop CLI editor");
    await window.getByLabel("Role", {exact: true}).selectOption("editor");
    await window.getByRole("button", {name: "Create credential"}).click();
    const issued = window.getByLabel("Copy this token now");
    await issued.waitFor();
    const env = {...process.env, METIS_API_ORIGIN: new URL(window.url()).origin, METIS_LIBRARY_ID: reopened.library,
      METIS_TOKEN: await issued.inputValue()};
    await window.getByRole("button", {name: "Close", exact: true}).click();
    const cli = upgrade || process.env.METIS_PACKAGED_APP ? join(await app.evaluate(() => process.resourcesPath), "app", "metis", "agents", "cli.mjs")
      : fileURLToPath(new URL("../agents/cli.mjs", import.meta.url));
    async function runCli(operation, ...args) { return JSON.parse((await exec(process.execPath, [cli, operation, ...args], {env})).stdout); }
    const researchPolicy = await runCli("getResearchPolicy");
    assert.equal(researchPolicy.policy.inference, "disabled");
    assert.equal(researchPolicy.usage.remaining, 0);
    async function jsonRequest(name, payload) {
      const path = join(profile, name + ".json");
      await writeFile(path, JSON.stringify(payload));
      return ["--json", path];
    }
    const {items: [listed]} = await runCli("listItems", "--query", "q=Desktop persistence");
    assert.equal(listed.id, originalItem);
    const item = ["--path", "id=" + listed.id];
    const record = await runCli("getItem", ...item);
    const agent = new Client({name: "desktop-upgrade-test", version: "1.0.0"}, {versionNegotiation: {mode: "modern"}});
    try {
      await agent.connect(new StdioClientTransport({command: process.execPath, args: [join(dirname(cli), "stdio.mjs")], env}));
      const {resources: [{uri}]} = await agent.listResources();
      const {cursor} = JSON.parse((await agent.readResource({uri})).contents[0].text);
      const updates = new EventEmitter();
      agent.setNotificationHandler("notifications/resources/updated", ({params}) => updates.emit("update", params.uri));
      const nextUpdate = () => once(updates, "update", {signal: AbortSignal.timeout(5000)});
      const [[initial], subscription] = await Promise.all([nextUpdate(), agent.listen({resourceSubscriptions: [uri]})]);
      assert.equal(initial, uri);
      const args = await jsonRequest("cli-edit", {baseRevision: record.revision, fields: {publisher: "Local library press"}});
      const [[updated], edit] = await Promise.all([nextUpdate(),
        runCli("patchItemFields", ...item, "--header", "Idempotency-Key=" + randomUUID(), ...args)]);
      assert.equal(updated, uri);
      const {structuredContent: {changes}} = await agent.callTool({name: "list_library_changes", arguments: {after: cursor}});
      assert.ok(changes.some(change => change.id === listed.id && change.cursor === edit.cursor));
      await subscription.close();
    } finally { await agent.close(); }
    await window.getByRole("button", {name: "Desktop persistence", exact: true}).click();
    await window.getByText("Bibliographic details", {exact: true}).click();
    await window.waitForFunction(() => document.querySelector('[data-field="publisher"]').value === "Local library press");
    const {styleVersion, localeVersion} = await runCli("listStyles");
    const transfer = await runCli("exportCitations", ...await jsonRequest("cli-citation", {
      version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion,
      clusters: [{id: "desktop", references: [{id: listed.id}]}]
    }));
    const rendered = await runCli("renderCitations", ...await jsonRequest("cli-marker", transfer));
    assert.match(rendered.bibliography[0], /Desktop persistence/);
    const ris = join(profile, "desktop.ris"), format = ["--path", "format=ris"];
    const bibliography = await runCli("exportFormattedBibliography", ...format);
    await writeFile(ris, bibliography.parts.join(""));
    const parsed = await runCli("parseBibliographyText", ...format, "--input", ris);
    assert.deepEqual(parsed.items.map(({id, title}) => ({id, title})), [{id: listed.id, title: "Desktop persistence"}]);
    assert.ok(bibliography.report.issues.some(issue => issue.fields?.includes("publisher")));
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
    if (upgrading) {
      await app.close();
      app = null;
      app = await launch(installed);
      const restarted = await app.firstWindow();
      await restarted.getByRole("button", {name: "Desktop persistence", exact: true}).waitFor();
      assert.equal((await settings()).library, original.library);
      assert.ok(await ownerToken(restarted) === originalToken, "The local API credential changed after restart");
      if (upgrade) {
        assert.equal(await app.evaluate(({app}) => app.getVersion()), candidateVersion);
        console.log(JSON.stringify({platform: process.platform, previousVersion: initialVersion, candidateVersion,
          protectedProfilePreserved: true, originalAttachmentVerified: true, originalAnnotationOpenedFromProtocol: true}));
      }
    }
  } finally {
    try {
      if (app) await app.close();
      await upgrade?.uninstall?.();
    } finally { await rm(root, {recursive: true, force: true}); }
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

test("desktop model settings start evidence-backed research and survive restart", {timeout: 120000}, async () => {
  const profile = await mkdtemp(join(tmpdir(), "metis-window-model-"));
  const useKey = process.platform !== "linux" || process.env.METIS_TEST_PROTECTED_CREDENTIALS === "1";
  const secret = randomUUID(), configuredModel = "metis-local-fixture", calls = [];
  const quote = "the archive opened in 1974";
  const provider = createServer(async (req, res) => {
    const input = JSON.parse(Buffer.concat(await req.toArray()));
    calls.push({url: req.url, model: input.model, reasoningEffort: input.reasoning_effort, key: req.headers.authorization});
    const {passages} = JSON.parse(input.messages.at(-1).content);
    const source = passages.find(passage => passage.text.includes(quote));
    const content = JSON.stringify({findings: [{claim: "The archive opened in 1974.", evidence: [{passage: source?.id, quote}]}]});
    res.end(JSON.stringify({model: configuredModel, choices: [{message: {content}}]}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const endpoint = "http://127.0.0.1:" + provider.address().port + "/v1/chat/completions";
  let app;
  async function openSettings(page) {
    await page.getByRole("button", {name: "Research workspace", exact: true}).click();
    await page.getByRole("button", {name: "Local model settings", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "Local model settings"});
    await dialog.getByLabel("Completion endpoint").waitFor();
    return dialog;
  }
  try {
    app = await launchDesktop(profile);
    const first = await app.firstWindow();
    const settings = await openSettings(first);
    await settings.getByLabel("Completion endpoint").fill(endpoint);
    await settings.getByLabel("Model name").fill(configuredModel);
    await settings.getByLabel("Reasoning effort").selectOption("low");
    if (useKey) await settings.getByLabel("API key (optional)", {exact: true}).fill(secret);
    await settings.getByRole("button", {name: "Save model"}).click();
    try { await settings.getByText("Model saved.", {exact: true}).waitFor(); }
    catch (error) { throw new Error(await settings.locator("#desktopResearchStatus").textContent(), {cause: error}); }
    assert.equal(await settings.getByLabel("API key (optional)", {exact: true}).inputValue(), "");
    const disk = await readFile(join(profile, "research-provider.json"), "utf8");
    assert.equal(JSON.parse(disk).key?.version, useKey ? 1 : undefined);
    assert.ok(!disk.includes(secret));
    assert.ok(!JSON.stringify(await first.evaluate(() => window.metisDesktop.researchSettings())).includes(secret));
    await settings.getByRole("button", {name: "Close", exact: true}).click();
    await first.getByRole("dialog", {name: "Research workspace"}).getByRole("button", {name: "Close", exact: true}).click();
    await first.getByRole("button", {name: "Add reference"}).click();
    await first.getByLabel("Title", {exact: true}).fill("Model settings evidence");
    await first.getByRole("button", {name: "Save reference"}).click();
    await first.getByRole("button", {name: "Model settings evidence", exact: true}).waitFor();
    await first.getByLabel("PDF file").setInputFiles(fileURLToPath(new URL("../fixtures/mixed-scan.pdf", import.meta.url)));
    await first.getByRole("button", {name: "Attach PDF", exact: true}).click();
    await first.getByText("PDF attached.", {exact: true}).waitFor();
    await first.getByRole("button", {name: "Read mixed-scan.pdf", exact: true}).waitFor();
    await first.locator("#researchMode").selectOption("summarise");
    const starting = first.waitForResponse(response => response.url().endsWith("/jobs") && response.request().method() === "POST");
    await first.getByRole("button", {name: "Run analysis", exact: true}).click();
    const submitted = await starting;
    assert.equal(submitted.status(), 202, await submitted.text());
    try { await first.locator("#findings li").filter({hasText: "The archive opened in 1974."}).waitFor({timeout: 20000}); }
    catch (error) { throw new Error(await first.locator("#researchState").textContent(), {cause: error}); }
    await first.getByRole("button", {name: "Read PDF page 2", exact: true}).waitFor();
    await first.locator("#findings").getByRole("button", {name: "Save as page note", exact: true}).click();
    await first.locator("#findings").getByRole("button", {name: "Open saved page note", exact: true}).click();
    const pdf = first.getByRole("dialog", {name: "mixed-scan.pdf", exact: true});
    const activeNote = '#annotationList li[aria-current="true"]';
    await pdf.locator(activeNote).getByText("The archive opened in 1974.", {exact: true}).waitFor();
    assert.equal(await pdf.locator("#readerEvidenceQuote").textContent(), quote);
    await pdf.getByRole("button", {name: "Close reader", exact: true}).click();
    assert.deepEqual(calls, [{url: "/v1/chat/completions", model: configuredModel, reasoningEffort: "low",
      key: useKey ? "Bearer " + secret : undefined}]);

    await app.close();
    app = null;
    app = await launchDesktop(profile);
    const reopened = await app.firstWindow();
    const after = await openSettings(reopened);
    assert.equal(await after.getByLabel("Completion endpoint").inputValue(), endpoint);
    assert.equal(await after.getByLabel("Model name").inputValue(), configuredModel);
    assert.equal(await after.getByLabel("Reasoning effort").inputValue(), "low");
    assert.equal(await after.getByLabel("API key (optional)", {exact: true}).inputValue(), "");
    assert.equal(await after.getByLabel("Remove saved API key", {exact: true}).isVisible(), useKey);
    assert.equal((await reopened.evaluate(() => window.metisDesktop.researchSettings())).configured, true);
    await after.getByRole("button", {name: "Remove model", exact: true}).click();
    await after.getByText("Model removed.", {exact: true}).waitFor();
    assert.equal(await after.getByLabel("Completion endpoint").inputValue(), "");
    await assert.rejects(readFile(join(profile, "research-provider.json")), {code: "ENOENT"});
    await after.getByRole("button", {name: "Close", exact: true}).click();
    const workspace = reopened.getByRole("dialog", {name: "Research workspace"});
    await workspace.getByRole("button", {name: "Summarise · Model settings evidence", exact: true}).click();
    await workspace.getByRole("button", {name: "Open saved page note", exact: true}).click();
    const saved = reopened.getByRole("dialog", {name: "mixed-scan.pdf", exact: true});
    await saved.locator(activeNote).getByText("The archive opened in 1974.", {exact: true}).waitFor();
    assert.equal(await saved.locator("#readerEvidenceQuote").textContent(), quote);
  } finally {
    if (app) await app.close();
    await new Promise(resolve => provider.close(resolve));
    await rm(profile, {recursive: true, force: true});
  }
});
