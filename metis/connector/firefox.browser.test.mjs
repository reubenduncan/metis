import test from "node:test";
import assert from "node:assert/strict";
import {execFile, spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from "node:fs/promises";
import https from "node:https";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";
import {firefoxConnector} from "./build-firefox.mjs";
import {packageFirefoxConnector, verifyFirefoxPackage} from "./package-firefox.mjs";

async function marionettePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const {port} = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

async function firefox(root, {id, profile, closeBrowsers}) {
  const executable = process.env.METIS_GECKODRIVER ??
    (process.env.GECKOWEBDRIVER ? join(process.env.GECKOWEBDRIVER, "geckodriver") : "geckodriver");
  const port = profile && await marionettePort();
  const driver = spawn(executable, ["--host", "127.0.0.1", "--port", "0", "--allow-system-access", "--profile-root", root,
    ...(port ? ["--marionette-port", String(port)] : [])], {stdio: ["ignore", "pipe", "pipe"]});
  const lines = createInterface({input: driver.stdout});
  let logs = "", endpoint, session;
  const record = message => { logs = (logs + message + "\n").slice(-4000); };
  driver.stderr.on("data", record);
  const closed = new Promise(resolve => driver.once("close", resolve));
  async function command(path, body, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(endpoint + (session ?? "") + path, {method, body: JSON.stringify(body),
      headers: {"content-type": "application/json"}, signal: AbortSignal.timeout(15000)})
      .catch(error => { throw new Error("Firefox WebDriver request failed\n" + logs, {cause: error}); });
    const {value} = await response.json();
    assert.ok(response.ok, value?.message);
    return value;
  }
  let closing;
  const close = () => closing ??= (async () => {
    try { if (session) await command("", undefined, "DELETE"); }
    finally {
      driver.kill();
      await closed;
      lines.close();
    }
  })();
  closeBrowsers.push(close);
  endpoint = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Geckodriver did not start\n" + logs)), 10000);
    lines.on("line", line => {
      record(line);
      const address = line.match(/Listening on (127\.0\.0\.1:\d+)/)?.[1];
      if (!address) return;
      clearTimeout(timeout);
      resolve("http://" + address);
    });
    driver.once("error", error => { clearTimeout(timeout); reject(error); });
    driver.once("exit", () => { clearTimeout(timeout); reject(new Error("Geckodriver exited\n" + logs)); });
  });
  const {sessionId} = await command("/session", {capabilities: {alwaysMatch: {
    browserName: "firefox", acceptInsecureCerts: true, "moz:firefoxOptions": {
      args: ["-headless", ...(profile ? ["-profile", profile] : [])],
      prefs: {"xpinstall.signatures.required": true, "extensions.update.enabled": false},
      ...(process.env.METIS_FIREFOX && {binary: process.env.METIS_FIREFOX})
    }
  }}});
  session = "/session/" + sessionId;
  async function install(path, temporary) {
    assert.equal(await command("/moz/addon/install", {path, temporary}), id);
  }
  const run = (script, ...args) => command("/execute/sync", {script, args});
  const context = context => command("/moz/context", {context});
  const element = async selector => (await command("/element", {using: "css selector", value: selector}))
    ["element-6066-11e4-a52e-4f735466cecf"];
  const click = async selector => command("/element/" + await element(selector) + "/click", {});
  const chooseFile = async (selector, path) => command("/element/" + await element(selector) + "/value", {text: path});
  const navigate = url => command("/url", {url});
  async function openTab(url) {
    const {handle} = await command("/window/new", {type: "tab"});
    await command("/window", {handle});
    await navigate(url);
  }
  const button = "#" + id.replace(/[^a-z0-9_-]/g, "_") + "-browser-action";
  async function pin() {
    await context("chrome");
    try {
      assert.equal(await run(`
        const ui = window.CustomizableUI;
        ui.addWidgetToArea(arguments[0].slice(1), ui.AREA_NAVBAR);
        return Boolean(document.querySelector(arguments[0]));
      `, button), true);
    } finally { await context("content"); }
  }
  async function installedAddon() {
    await context("chrome");
    try {
      const addon = await command("/execute/async", {script: `
        const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const [id, done] = arguments;
        AddonManager.getAddonByID(id).then(addon => done(addon && {
          version: addon.version, settings: addon.optionsURL,
          signed: Services.prefs.getBoolPref("xpinstall.signatures.required") &&
            addon.signedState >= AddonManager.SIGNEDSTATE_SIGNED,
          active: addon.isActive,
          temporary: addon.temporarilyInstalled
        }));
      `, args: [id]});
      assert.ok(addon, "Firefox did not retain the installed connector");
      return addon;
    } finally { await context("content"); }
  }
  async function signedVersion() {
    const {version, signed, active, temporary} = await installedAddon();
    assert.deepEqual({signed, active, temporary}, {signed: true, active: true, temporary: false});
    return version;
  }
  return {run, click, chooseFile, context, navigate, openTab, close, install, pin, installedAddon, signedVersion,
    button: button + " .unified-extensions-item-action-button"};
}

async function eventually(read, expected) {
  const end = Date.now() + 7000;
  let value;
  do {
    value = await read();
    if (value === expected || (Array.isArray(expected) && expected.includes(value))) return;
    await delay(75);
  } while (Date.now() < end);
  assert.equal(value, expected);
}

const signedCandidate = process.env.METIS_FIREFOX_SIGNED_XPI && resolve(process.env.METIS_FIREFOX_SIGNED_XPI);
const signedPrevious = process.env.METIS_FIREFOX_PREVIOUS_XPI && resolve(process.env.METIS_FIREFOX_PREVIOUS_XPI);
const firefoxTest = signedCandidate ? "signed Firefox connector retains access and queued captures after restart"
  : "Firefox captures publisher PDFs and transfers a recovered file without publisher credentials";
test(firefoxTest, {timeout: 90000}, async t => {
  const root = await mkdtemp(join(process.env.METIS_FIREFOX_TEST_ROOT ?? tmpdir(), "metis-firefox-"));
  const scope = randomUUID(), owner = randomUUID();
  const closeBrowsers = [];
  let db, server, publisher, incompleteDownload, receiving, receivingApi;
  const cleanup = async () => {
    incompleteDownload?.destroy();
    const browsers = await Promise.allSettled(closeBrowsers.map(close => close()));
    const servers = await Promise.allSettled([server?.shutdown(), receivingApi?.shutdown(),
      publisher?.listening && new Promise(resolve => publisher.close(resolve))]);
    const libraries = await Promise.allSettled([db?.close(), receiving?.close()]);
    await rm(root, {recursive: true, force: true});
    const errors = [...browsers, ...servers, ...libraries].filter(result => result.status === "rejected");
    if (errors.length) throw new AggregateError(errors.map(({reason}) => reason), "Firefox test cleanup failed");
  };
  try {
    assert.ok(!signedPrevious || signedCandidate, "Supply a signed candidate XPI when testing a previous release");
    const connector = await firefoxConnector({release: true});
    const id = connector.manifest.browser_specific_settings.gecko.id;
    let profile;
    if (signedCandidate) {
      await verifyFirefoxPackage(signedCandidate, connector);
      profile = join(root, "profile");
      await mkdir(profile);
    }
    const launchBrowser = () => firefox(root, {id, profile, closeBrowsers});
    let browser = await launchBrowser();
    let initialVersion;
    if (signedCandidate) {
      await browser.install(signedPrevious || signedCandidate, false);
      initialVersion = await browser.signedVersion();
    } else {
      const archive = await packageFirefoxConnector(root);
      await verifyFirefoxPackage(archive, connector);
      const unsignedXpi = join(root, "candidate.xpi");
      await rename(archive, unsignedXpi);
      await assert.rejects(browser.install(unsignedXpi, false), /ERROR_SIGNEDSTATE_REQUIRED|require.+sign|missing.+sign|not signed|signature/i);
      await browser.install(unsignedXpi, true);
    }
    await browser.pin();
    const {run, click, navigate} = browser;
    const {settings} = await browser.installedAddon();
    assert.match(settings, /^moz-extension:\/\/[^/]+\/settings\.html$/);
    db = await openLibrary(process.env.DATABASE_URL, scope);
    const member = await db.members.issue({name: "Firefox", role: "capture"});
    server = api(db, scope, owner, join(root, "blobs"), null, null);
    let offline = false, pdfOffline = false, watchedPdf;
    const [serve] = server.listeners("request");
    server.removeListener("request", serve);
    server.on("request", (req, res) => {
      const upload = req.method === "PUT" && req.url.includes("/pdf/");
      if ((offline && req.url.endsWith("/capture")) || (pdfOffline && upload)) {
        req.resume();
        res.writeHead(503, {"content-type": "application/json"});
        res.end(JSON.stringify({error: "Metis is temporarily offline"}));
        return;
      }
      if (upload && !watchedPdf && !signedPrevious) {
        watchedPdf = {key: req.headers["idempotency-key"], uploads: 0, receiptReads: 0};
        const end = res.end.bind(res);
        res.end = (body, ...args) => {
          if (res.statusCode !== 201) return end(body, ...args);
          const payload = Buffer.from(body);
          res.setHeader("content-length", payload.length);
          res.write(payload.subarray(0, 1));
          setTimeout(() => res.destroy(), 25).unref();
          return res;
        };
      }
      if (watchedPdf && upload && req.headers["idempotency-key"] === watchedPdf.key) watchedPdf.uploads++;
      if (watchedPdf && req.method === "GET" && req.url.endsWith("/receipts/" + watchedPdf.key)) watchedPdf.receiptReads++;
      serve(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const key = join(root, "key.pem"), cert = join(root, "cert.pem");
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert, "-days", "1"]);
    const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const queuedPdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
    const queuedDigest = createHash("sha256").update(queuedPdf).digest("hex");
    const downloads = [];
    const downloadStarted = Promise.withResolvers();
    publisher = https.createServer({key: await readFile(key), cert: await readFile(cert)}, (req, res) => {
      if (req.url === "/film") {
        const film = {"@context": "https://schema.org", "@type": "Movie", name: "Firefox survey film",
          director: {"@type": "Person", givenName: "Amina", familyName: "Bell"}, datePublished: "2025-06-08"};
        res.setHeader("content-type", "text/html; charset=utf-8");
        return res.end('<!doctype html><title>Publisher</title>' +
          `<script type="application/ld+json">${JSON.stringify(film)}</script>`);
      }
      if (req.url === "/interrupted.pdf") {
        incompleteDownload = res;
        res.writeHead(200, {"content-type": "application/pdf", "content-length": bytes.length});
        res.write(bytes.subarray(0, 32), () => downloadStarted.resolve());
        return;
      }
      if (["/article.pdf", "/direct.pdf", "/restricted.pdf", "/offline.pdf"].includes(req.url)) {
        res.setHeader("content-type", "application/pdf");
        if (req.url === "/article.pdf") downloads.push({cookie: req.headers.cookie, authorization: req.headers.authorization});
        if (req.url === "/direct.pdf") res.setHeader("access-control-allow-origin", "*");
        return res.end(req.url === "/offline.pdf" ? queuedPdf : bytes);
      }
      const queued = req.url === "/offline";
      const interrupted = req.url === "/interrupted";
      res.writeHead(200, {"content-type": "text/html", "set-cookie": "publisher_session=example; Path=/; SameSite=Lax"});
      res.end(`<!doctype html><title>Publisher</title>
        <link rel="canonical" href="${queued ? "/offline" : interrupted ? "/interrupted" : "/article"}">
        <meta name="citation_title" content="${queued ? "Firefox queued measurements" : interrupted ? "Firefox interrupted measurements" : "Firefox field measurements"}">
        <meta name="citation_journal_title" content="Example Journal">
        <meta name="citation_author" content="A. First">
        <meta name="citation_doi" content="10.5555/${queued ? "FF002" : interrupted ? "FF003" : "FF001"}">
        <meta name="citation_pdf_url" content="${queued ? "/offline.pdf" : interrupted ? "/interrupted.pdf" : "/article.pdf"}">`);
    });
    publisher.listen(0, "127.0.0.1");
    await once(publisher, "listening");
    const publisherOrigin = "https://localhost:" + publisher.address().port;
    await navigate(settings);
    await eventually(() => run('return typeof document.querySelector("form").onsubmit'), "function");
    await run(`
      for (const [id, value] of arguments[0]) document.getElementById(id).value = value;
    `, [["origin", origin], ["library", scope], ["token", member.token]]);
    await click("form button");
    await eventually(() => run('return document.querySelector("#status").textContent'),
      "Connected. Use the toolbar button on a web page to capture it.");
    assert.equal(await run('return document.querySelector("#token").value'), "");
    await navigate(publisherOrigin + "/article?campaign=1");
    assert.match(await run("return document.cookie"), /publisher_session=example/);
    const capture = async (hint, badge = "OK") => {
      const {context, click, run, button} = browser;
      await context("chrome");
      try {
        await click(button);
        await eventually(() => run(`
          return document.l10n.getAttributes(document.querySelector(arguments[0])).args.extensionTitle;
        `, button), hint);
        assert.equal(await run('return document.querySelector(arguments[0]).getAttribute("badge")', button), badge);
      } finally { await context("content"); }
    };
    await capture("Reference and PDF saved in Metis");
    if (!signedPrevious) {
      assert.match(watchedPdf?.key, /^[a-f0-9-]{36}$/);
      assert.equal(watchedPdf.uploads, 1);
      assert.equal(watchedPdf.receiptReads, 1);
    }
    await capture("Reference and PDF are in Metis");
    assert.deepEqual(downloads, Array.from({length: 2}, () => ({cookie: undefined, authorization: undefined})));
    const {items} = await db.list(null, "");
    assert.equal(items.length, 1);
    assert.deepEqual((await db.get(items[0].id)).data, {
      id: items[0].id, type: "article-journal", title: "Firefox field measurements",
      URL: publisherOrigin + "/article", DOI: "10.5555/ff001", "container-title": "Example Journal",
      author: [{literal: "A. First"}],
      attachments: [{name: "article.pdf", sha256: digest, size: bytes.length, contentType: "application/pdf", source: "browser-capture"}]
    });
    const stored = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + digest,
      {headers: {authorization: "Bearer " + owner}});
    assert.equal(stored.status, 200);
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
    await navigate(publisherOrigin + "/direct.pdf");
    await capture("Reference and PDF saved in Metis");
    await navigate(publisherOrigin + "/restricted.pdf");
    const recoveryHint = "Reference is in Metis. Attach a saved PDF in Metis Connector settings.";
    await capture(signedPrevious ? [recoveryHint, "Reference is in Metis. The publisher PDF could not be attached."] : recoveryHint);
    const all = await db.list(null, "");
    assert.equal(all.items.length, 3);
    const refs = await Promise.all(all.items.map(({id}) => db.get(id)));
    assert.equal(refs.find(({data}) => data.URL.endsWith("/direct.pdf")).data.attachments[0].sha256, digest);
    assert.equal(refs.find(({data}) => data.URL.endsWith("/restricted.pdf")).data.attachments, undefined);

    offline = true;
    await navigate(publisherOrigin + "/offline");
    await capture("Reference and PDF queued for Metis", "...");
    assert.equal((await db.list(null, "")).items.length, 3);
    const queuedBlob = () => fetch(origin + "/v1/libraries/" + scope + "/blobs/" + queuedDigest,
      {headers: {authorization: "Bearer " + owner}});
    assert.equal((await queuedBlob()).status, 404);
    await navigate(settings);
    await eventually(() => run('return document.querySelector("#captures li")?.textContent.includes("Reference and PDF queued")'), true);
    if (signedCandidate) {
      if (signedPrevious) {
        await browser.context("chrome");
        try {
          assert.equal(await browser.run("return Services.vc.compare(arguments[0], arguments[1]) > 0",
            connector.manifest.version, initialVersion), true, "The candidate must be newer than the previous XPI");
        } finally { await browser.context("content"); }
        // Replacing the add-on destroys its options tab while WebDriver is waiting for the install response.
        await browser.navigate("about:blank");
        await browser.install(signedCandidate, false);
      }
      assert.equal(await browser.signedVersion(), connector.manifest.version);
      await browser.close();
      browser = await launchBrowser();
      assert.equal(await browser.signedVersion(), connector.manifest.version);
      assert.equal((await browser.installedAddon()).settings, settings);
      await browser.pin();
      await browser.navigate(settings);
      await eventually(() => browser.run('return document.querySelector("#origin").value'), origin);
      assert.equal(await browser.run('return document.querySelector("#library").value'), scope);
      await eventually(() => browser.run('return document.querySelector("#captures li")?.textContent.includes("Reference and PDF queued")'), true);
    }
    offline = false;
    await browser.click("#retry");
    await eventually(() => browser.run('return document.querySelector("#capture-status").textContent'), "Pending captures synced.");
    const updated = await db.list(null, "");
    assert.equal(updated.items.length, 4);
    const records = await Promise.all(updated.items.map(({id}) => db.get(id)));
    assert.deepEqual(records.find(({data}) => data.DOI === "10.5555/ff002").data.attachments,
      [{name: "offline.pdf", sha256: queuedDigest, size: queuedPdf.length, contentType: "application/pdf", source: "browser-capture"}]);
    const syncedPdf = await queuedBlob();
    assert.equal(syncedPdf.status, 200);
    assert.deepEqual(Buffer.from(await syncedPdf.arrayBuffer()), queuedPdf);
    if (signedCandidate) {
      await browser.navigate(publisherOrigin + "/offline");
      await capture("Reference and PDF are in Metis");
      assert.equal((await db.list(null, "")).items.length, 4);
    }
    if (signedPrevious) {
      await browser.navigate(publisherOrigin + "/restricted.pdf");
      await capture(recoveryHint);
    }
    const savedPdf = join(root, "Saved edition.pdf");
    const savedBytes = Buffer.concat([bytes, Buffer.from("\n% Saved by the reader\n")]);
    const savedDigest = createHash("sha256").update(savedBytes).digest("hex");
    await writeFile(savedPdf, savedBytes);
    await browser.navigate(settings);
    const fileInput = '#pdf-recoveries input[type="file"]';
    await eventually(() => browser.run("return Boolean(document.querySelector(arguments[0]))", fileInput), true);
    pdfOffline = true;
    await browser.chooseFile(fileInput, savedPdf);
    await eventually(() => browser.run('return document.querySelector("#captures li")?.textContent.includes("Metis is temporarily offline")'), true);
    const restricted = refs.find(({data}) => data.URL.endsWith("/restricted.pdf"));
    const retained = randomUUID();
    await db.put(retained, randomUUID(), 0, {type: restricted.data.type, title: "Retained Firefox reference"});
    await db.markDuplicate(restricted.id, randomUUID(), {baseRevision: restricted.revision, target: retained, targetRevision: 1});
    pdfOffline = false;
    await browser.click("#retry");
    await eventually(() => browser.run('return document.querySelector("#capture-status").textContent'), "Pending captures synced.");
    assert.equal((await db.get(restricted.id)).data.attachments, undefined);
    assert.deepEqual((await db.get(retained)).data.attachments, [{name: "Saved edition.pdf", sha256: savedDigest,
      size: savedBytes.length, contentType: "application/pdf", source: "browser-capture"}]);
    assert.equal((await db.list(null, "")).items.length, 4);

    const receivingScope = randomUUID(), receivingOwner = randomUUID();
    receiving = await openLibrary(process.env.DATABASE_URL, receivingScope);
    receivingApi = api(receiving, receivingScope, receivingOwner, join(root, "receiving-blobs"), null, null);
    receivingApi.listen(0, "127.0.0.1");
    await once(receivingApi, "listening");
    const receivingBase = "http://127.0.0.1:" + receivingApi.address().port + "/v1/libraries/" + receivingScope;
    const exported = await fetch(origin + "/v1/libraries/" + scope + "/items/" + retained + "/package",
      {headers: {authorization: "Bearer " + owner}});
    assert.equal(exported.status, 200);
    const imported = await fetch(receivingBase + "/reference-packages", {method: "POST", body: await exported.arrayBuffer(),
      headers: {authorization: "Bearer " + receivingOwner, "content-type": "application/zip", "idempotency-key": randomUUID()}});
    assert.equal(imported.status, 201, await imported.clone().text());
    assert.equal((await imported.json()).id, retained);
    assert.deepEqual(await receiving.resolveReferenceLink(restricted.id, savedDigest),
      {id: retained, matchedBy: "alias", attachmentAvailable: true});
    const transferredPdf = await fetch(receivingBase + "/blobs/" + savedDigest, {headers: {authorization: "Bearer " + receivingOwner}});
    assert.equal(transferredPdf.status, 200);
    assert.deepEqual(Buffer.from(await transferredPdf.arrayBuffer()), savedBytes);

    const beforeRecapture = await db.changeCursor();
    await browser.navigate(publisherOrigin + "/restricted.pdf");
    await capture(recoveryHint);
    const [recaptured] = await db.changes(beforeRecapture);
    assert.equal(recaptured.id, retained);
    assert.equal(recaptured.created, false);
    assert.equal((await db.list(null, "")).items.length, 4);

    await browser.navigate(publisherOrigin + "/interrupted");
    await browser.context("chrome");
    try { await browser.click(browser.button); }
    finally { await browser.context("content"); }
    await Promise.race([downloadStarted.promise, delay(7000, null, {ref: false}).then(() => {
      throw new Error("The publisher did not begin the PDF download");
    })]);
    await browser.openTab(settings);
    await eventually(() => browser.run('return document.querySelector("#captures li")?.textContent.includes("Firefox interrupted measurements")'), true);
    assert.equal((await db.list(null, "")).items.length, 4);
    incompleteDownload.destroy();
    await eventually(() => browser.run('return document.querySelector("#pdf-recoveries li")?.textContent.includes("Firefox interrupted measurements")'), true);
    const interrupted = (await db.list(null, "Firefox interrupted measurements")).items[0];
    assert.equal((await db.get(interrupted.id)).data.DOI, "10.5555/ff003");
    assert.equal((await db.get(interrupted.id)).data.attachments, undefined);

    await browser.navigate(publisherOrigin + "/film");
    await capture("Reference saved in Metis");
    const {items: [film]} = await db.list(null, "Amina Bell", {mode: "metadata"});
    assert.ok(film);
    assert.deepEqual((await db.get(film.id)).data, {id: film.id, title: "Firefox survey film", type: "motion_picture",
      URL: publisherOrigin + "/film", director: [{given: "Amina", family: "Bell"}], issued: {"date-parts": [[2025, 6, 8]]}});
  } finally { t.after(cleanup); }
});
