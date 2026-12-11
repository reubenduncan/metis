import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {_electron} from "playwright";
import * as Y from "yjs";
import {openHosted} from "../service/hosted.mjs";
import {apiServer} from "../service/server.mjs";

test("packaged desktop reopens a shared library offline and syncs drafts after reconnecting", {
  timeout: 150000,
  skip: !(process.env.DATABASE_URL && process.env.METIS_PACKAGED_APP) && "Requires a test database and packaged Metis"
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-shared-window-"));
  const profile = join(root, "desktop"), topology = join(root, "topology.json");
  const scope = randomUUID(), item = randomUUID(), owner = randomBytes(32).toString("hex");
  const shard = "desktop-" + randomUUID().slice(0, 8);
  await writeFile(topology, JSON.stringify({directoryEnv: "DATABASE_URL", shards: [
    {id: shard, region: "test", databaseEnv: "DATABASE_URL", blobRoot: join(root, "server-files")}
  ]}));
  const hosted = await openHosted(topology);
  let gateway, app, port;
  t.after(async () => {
    await app?.close();
    if (gateway?.listening) await gateway.shutdown();
    await hosted.close();
    await rm(root, {recursive: true, force: true});
  });
  await hosted.migrate();
  await hosted.provision(scope, shard, owner);
  const {library} = await hosted.resolveLibrary(scope);
  const {token} = await library.members.issue({name: "Desktop editor", role: "editor"});
  async function startGateway() {
    gateway = apiServer(hosted.resolveLibrary, {ready: hosted.ready, provider: null, discover: null});
    gateway.listen(port ?? 0, "127.0.0.1");
    await once(gateway, "listening");
    port = gateway.address().port;
    return "http://127.0.0.1:" + port;
  }
  const origin = await startGateway();
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const upload = await fetch(origin + "/v1/libraries/" + scope + "/blobs/" + sha256, {method: "PUT", body: pdf,
    headers: {authorization: "Bearer " + token, "content-type": "application/octet-stream"}});
  assert.equal(upload.status, 200);
  await library.put(item, randomUUID(), 0, {type: "book", title: "Hosted notes", attachments: [{sha256, name: "Wonderland.pdf"}]});
  const document = new Y.Doc();
  document.getText("body").insert(0, "Shared library note");
  await library.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(document)));

  const launch = async () => {
    app = await _electron.launch({executablePath: process.env.METIS_PACKAGED_APP,
      args: process.env.METIS_TEST_NO_SANDBOX === "1" ? ["--no-sandbox"] : [], env: {...process.env, METIS_DESKTOP_PROFILE: profile}});
    return app.firstWindow();
  };
  let window = await launch();
  await window.getByRole("heading", {name: "Library", exact: true}).waitFor();
  const localOrigin = new URL(window.url()).origin;
  await window.getByRole("button", {name: "Library connection"}).click();
  await window.getByLabel("Server address").fill(origin);
  await window.getByLabel("Shared library ID").fill(scope);
  await window.getByLabel("Shared library access token").fill(token);
  await window.getByRole("button", {name: "Open shared library"}).click();
  await window.getByRole("button", {name: "Hosted notes", exact: true}).click();
  assert.equal(new URL(window.url()).origin, localOrigin);
  assert.doesNotMatch(await readFile(join(profile, "shared-library.json"), "utf8"), new RegExp(token));
  await window.waitForFunction(() => document.getElementById("note").value === "Shared library note");
  const ranged = await window.evaluate(async digest => {
    const session = await window.metisDesktop.session();
    const response = await fetch(session.base + "/blobs/" + digest, {headers: {
      authorization: "Bearer " + session.token, range: "bytes=0-4"
    }});
    return {status: response.status, text: await response.text()};
  }, sha256);
  assert.deepEqual(ranged, {status: 206, text: "%PDF-"});
  await window.getByRole("button", {name: "Keep Wonderland.pdf offline"}).click();
  await window.getByRole("button", {name: "Remove offline copy of Wonderland.pdf"}).waitFor();

  await gateway.shutdown();
  await window.getByLabel("Title", {exact: true}).fill("Desktop title draft");
  await window.getByRole("button", {name: "Save reference"}).click();
  await window.getByText("Desktop title draft · Waiting to sync", {exact: true}).waitFor();
  await window.getByLabel("Shared note", {exact: true}).fill("Shared library note with an offline edit");
  await window.getByRole("heading", {name: "Pending shared notes"}).waitFor();
  await window.getByRole("button", {name: "Add reference"}).click();
  await window.getByLabel("Title", {exact: true}).fill("Created while offline");
  await window.getByRole("button", {name: "Save reference"}).click();
  await window.getByText("Created while offline · Waiting to sync", {exact: true}).waitFor();
  await app.close();
  app = null;

  window = await launch();
  await window.getByText("Showing saved library data.", {exact: false}).waitFor();
  await window.getByRole("button", {name: "Hosted notes", exact: true}).click();
  await window.waitForFunction(() => document.getElementById("title").value === "Desktop title draft");
  await window.waitForFunction(() => document.getElementById("note").value === "Shared library note with an offline edit");
  await window.getByRole("button", {name: "Read Wonderland.pdf"}).click();
  await window.locator("#readerSheet").waitFor({state: "visible"});
  await window.getByRole("button", {name: "Close reader"}).click();

  await library.patch(item, randomUUID(), 1, {publisher: "Remote editor"});
  const remoteUpdate = Y.encodeStateVector(document);
  document.getText("body").insert(0, "Remote prefix. ");
  await library.mergeNote(item, Buffer.from(Y.encodeStateAsUpdate(document, remoteUpdate)));
  await startGateway();
  await window.getByRole("button", {name: "Desktop title draft", exact: true}).waitFor();
  await window.getByRole("button", {name: "Created while offline", exact: true}).waitFor();
  await window.getByRole("heading", {name: "Pending shared notes"}).waitFor({state: "hidden"});
  assert.equal((await library.get(item)).data.publisher, "Remote editor");
  const result = new Y.Doc();
  Y.applyUpdate(result, Buffer.from((await library.note(item)).snapshot, "base64"));
  assert.equal(result.getText("body").toString(), "Remote prefix. Shared library note with an offline edit");
  await window.getByRole("button", {name: "Library connection"}).click();
  await window.getByRole("button", {name: "Use local library"}).click();
  await window.getByText("Research library", {exact: true}).waitFor();
  assert.equal(await window.getByRole("button", {name: "Desktop title draft", exact: true}).count(), 0);
});
