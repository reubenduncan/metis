import test from "node:test";
import assert from "node:assert/strict";
import {execFile, spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import https from "node:https";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";
import {buildFirefoxConnector} from "./build-firefox.mjs";

async function firefox(t, root, extension) {
  const executable = process.env.METIS_GECKODRIVER ??
    (process.env.GECKOWEBDRIVER ? join(process.env.GECKOWEBDRIVER, "geckodriver") : "geckodriver");
  const driver = spawn(executable, ["--host", "127.0.0.1", "--port", "0", "--allow-system-access", "--profile-root", root],
    {stdio: ["ignore", "pipe", "pipe"]});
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
  t.after(async () => {
    try { if (session) await command("", undefined, "DELETE"); }
    finally {
      driver.kill();
      await closed;
      lines.close();
    }
  });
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
  const manifest = await buildFirefoxConnector(extension);
  const id = manifest.browser_specific_settings.gecko.id;
  const uuid = randomUUID();
  const {sessionId} = await command("/session", {capabilities: {alwaysMatch: {
    browserName: "firefox", acceptInsecureCerts: true, "moz:firefoxOptions": {
      args: ["-headless"], prefs: {"extensions.webextensions.uuids": JSON.stringify({[id]: uuid})},
      ...(process.env.METIS_FIREFOX && {binary: process.env.METIS_FIREFOX})
    }
  }}});
  session = "/session/" + sessionId;
  assert.equal(await command("/moz/addon/install", {path: extension, temporary: true}), id);
  const run = (script, ...args) => command("/execute/sync", {script, args});
  const context = context => command("/moz/context", {context});
  const element = async selector => (await command("/element", {using: "css selector", value: selector}))
    ["element-6066-11e4-a52e-4f735466cecf"];
  const click = async selector => command("/element/" + await element(selector) + "/click", {});
  const navigate = url => command("/url", {url});
  const button = "#" + id.replace(/[^a-z0-9_-]/g, "_") + "-browser-action";
  await context("chrome");
  assert.equal(await run(`
    const ui = window.CustomizableUI;
    ui.addWidgetToArea(arguments[0].slice(1), ui.AREA_NAVBAR);
    return Boolean(document.querySelector(arguments[0]));
  `, button), true);
  await context("content");
  return {run, click, context, navigate, button: button + " .unified-extensions-item-action-button",
    settings: "moz-extension://" + uuid + "/settings.html"};
}

async function eventually(read, expected) {
  const end = Date.now() + 7000;
  let value;
  do {
    value = await read();
    if (value === expected) return;
    await delay(75);
  } while (Date.now() < end);
  assert.equal(value, expected);
}

test("Firefox toolbar captures publisher metadata and PDF bytes without publisher credentials", {timeout: 45000}, async t => {
  const root = await mkdtemp(join(process.env.METIS_FIREFOX_TEST_ROOT ?? tmpdir(), "metis-firefox-"));
  const scope = randomUUID(), owner = randomUUID();
  let db, server, publisher;
  const cleanup = async () => {
    if (server) await server.shutdown();
    if (publisher?.listening) await new Promise(resolve => publisher.close(resolve));
    await db?.close();
    await rm(root, {recursive: true, force: true});
  };
  try {
    const {run, click, context, navigate, button, settings} = await firefox(t, root, join(root, "extension"));
    db = await openLibrary(process.env.DATABASE_URL, scope);
    const member = await db.members.issue({name: "Firefox", role: "capture"});
    server = api(db, scope, owner, join(root, "blobs"), null, null);
    let offline = false;
    const [serve] = server.listeners("request");
    server.removeListener("request", serve);
    server.on("request", (req, res) => {
      if (offline && req.url.endsWith("/capture")) {
        req.resume();
        res.writeHead(503, {"content-type": "application/json"});
        res.end(JSON.stringify({error: "Metis is temporarily offline"}));
      } else serve(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const key = join(root, "key.pem"), cert = join(root, "cert.pem");
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert, "-days", "1"]);
    const bytes = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const downloads = [];
    publisher = https.createServer({key: await readFile(key), cert: await readFile(cert)}, (req, res) => {
      if (["/article.pdf", "/direct.pdf", "/restricted.pdf", "/offline.pdf"].includes(req.url)) {
        res.setHeader("content-type", "application/pdf");
        if (req.url === "/article.pdf") downloads.push({cookie: req.headers.cookie, authorization: req.headers.authorization});
        if (req.url === "/direct.pdf") res.setHeader("access-control-allow-origin", "*");
        return res.end(bytes);
      }
      const queued = req.url === "/offline";
      res.writeHead(200, {"content-type": "text/html", "set-cookie": "publisher_session=example; Path=/; SameSite=Lax"});
      res.end(`<!doctype html><title>Publisher</title>
        <link rel="canonical" href="${queued ? "/offline" : "/article"}">
        <meta name="citation_title" content="${queued ? "Firefox queued measurements" : "Firefox field measurements"}">
        <meta name="citation_journal_title" content="Example Journal">
        <meta name="citation_author" content="A. First">
        <meta name="citation_doi" content="10.5555/${queued ? "FF002" : "FF001"}">
        <meta name="citation_pdf_url" content="${queued ? "/offline.pdf" : "/article.pdf"}">`);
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
    await capture("Reference is in Metis. The publisher PDF could not be attached.");
    const all = await db.list(null, "");
    assert.equal(all.items.length, 3);
    const refs = await Promise.all(all.items.map(({id}) => db.get(id)));
    assert.equal(refs.find(({data}) => data.URL.endsWith("/direct.pdf")).data.attachments[0].sha256, digest);
    assert.equal(refs.find(({data}) => data.URL.endsWith("/restricted.pdf")).data.attachments, undefined);

    offline = true;
    await navigate(publisherOrigin + "/offline");
    await capture("Reference and PDF queued for Metis", "...");
    assert.equal((await db.list(null, "")).items.length, 3);
    await navigate(settings);
    await eventually(() => run('return document.querySelector("#captures li")?.textContent.includes("Reference and PDF queued")'), true);
    offline = false;
    await click("#retry");
    await eventually(() => run('return document.querySelector("#capture-status").textContent'), "Pending captures synced.");
    const updated = await db.list(null, "");
    assert.equal(updated.items.length, 4);
    const records = await Promise.all(updated.items.map(({id}) => db.get(id)));
    assert.deepEqual(records.find(({data}) => data.DOI === "10.5555/ff002").data.attachments,
      [{name: "offline.pdf", sha256: digest, size: bytes.length, contentType: "application/pdf", source: "browser-capture"}]);
  } finally { t.after(cleanup); }
});
