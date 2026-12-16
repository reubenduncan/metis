import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {WebSocket, WebSocketServer} from "ws";
import {httpErrorIdHeader} from "../service/http-errors.mjs";
import {apiServer} from "../service/server.mjs";
import {hostedWorkspace} from "./hosted-workspace.mjs";

const listen = async server => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
};

test("desktop shared workspaces isolate API traffic, validate live connections and restore protected settings", {timeout: 12000}, async t => {
  const home = await mkdtemp(join(tmpdir(), "metis-shared-workspace-"));
  const library = randomUUID(), token = randomUUID(), errorId = randomUUID(), requests = [];
  const path = "/v1/libraries/" + library;
  const credentialStore = {
    async seal(value) { return Buffer.from([...Buffer.from(value)].map(byte => byte ^ 0xaa)); },
    async open(bytes) { return {result: Buffer.from([...bytes].map(byte => byte ^ 0xaa)).toString()}; }
  };
  const workspace = hostedWorkspace(home, credentialStore);
  const remote = createServer(async (req, res) => {
    requests.push({path: req.url, headers: req.headers, bytes: Buffer.concat(await req.toArray()).toString()});
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    if (req.url === path + "/session") return res.writeHead(200, {"content-type": "application/json"}).end('{"role":"editor"}');
    if (req.url === path + "/redirect") return res.writeHead(302, {location: "/unexpected"}).end();
    if (req.url === path + "/reference-packages") {
      return res.writeHead(500, {"content-type": "application/json", [httpErrorIdHeader]: errorId}).end('{"error":"Internal service error"}');
    }
    if (req.url.endsWith("/package?annotations=true&archivedPdfs=true")) {
      return res.writeHead(200, {"content-type": "application/zip", "x-metis-reference-package-version": "2",
        "x-metis-reference-package-archived-pdfs": "true"}).end("archive");
    }
    return res.writeHead(200, {"content-type": "text/html", "set-cookie": "forbidden=1"}).end("<script>throw 1</script>");
  });
  const remoteSocket = new WebSocketServer({server: remote, path: path + "/events"});
  remoteSocket.on("connection", socket => socket.on("message", message => {
    socket.send(message.toString());
    if (JSON.parse(message).heartbeat) socket.send('{"type":"heartbeat","intervalMs":15000}');
  }));
  const proxy = apiServer(() => null, {ready: async () => true, provider: null, discover: null, desktopWorkspace: workspace});
  const [origin, local] = await Promise.all([listen(remote), listen(proxy)]);
  t.after(async () => {
    workspace.close();
    for (const socket of remoteSocket.clients) socket.terminate();
    await Promise.all([new Promise(resolve => remote.close(resolve)), proxy.shutdown()]);
    await rm(home, {recursive: true, force: true});
  });
  await assert.rejects(workspace.connect({origin: origin + "/unexpected", library, token}), /origin/);
  assert.equal(await workspace.connect({origin, library, token, remember: true}), true);
  const active = workspace.session;
  const address = local + active.base;
  const headers = {authorization: "Bearer " + active.token};
  assert.notEqual(active.token, token);
  assert.equal((await fetch(address + "/items")).status, 401);
  assert.equal((await fetch(address.replace(library, randomUUID()) + "/items", {headers})).status, 401);
  assert.equal(requests.length, 1);

  const response = await fetch(address + "/items/" + randomUUID(), {method: "PATCH", body: "draft",
    headers: {...headers, "idempotency-key": library, "x-secret": "private", cookie: "local=1"}});
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(await response.text(), "<script>throw 1</script>");
  assert.equal(requests.at(-1).headers["idempotency-key"], library);
  assert.equal(requests.at(-1).headers.cookie, undefined);
  assert.equal(requests.at(-1).headers["x-secret"], undefined);
  assert.equal(requests.at(-1).bytes, "draft");
  assert.equal((await fetch(address + "/redirect", {headers})).status, 502);
  assert.ok(!requests.some(entry => entry.path === "/unexpected"));
  const annotated = await fetch(address + "/items/" + randomUUID() + "/package?annotations=true&archivedPdfs=true", {headers});
  assert.equal(annotated.headers.get("x-metis-reference-package-version"), "2");
  assert.equal(annotated.headers.get("x-metis-reference-package-archived-pdfs"), "true");
  assert.equal(await annotated.text(), "archive");
  const failedTransfer = await fetch(address + "/reference-packages", {method: "POST", body: "archive", headers});
  assert.equal(failedTransfer.status, 500);
  assert.equal(failedTransfer.headers.get(httpErrorIdHeader), errorId);
  assert.deepEqual(await failedTransfer.json(), {error: "Internal service error"});

  const live = new WebSocket(address.replace("http", "ws") + "/events");
  await once(live, "open");
  const frames = [];
  const received = new Promise(resolve => live.on("message", function collect(raw) {
    frames.push(JSON.parse(raw));
    if (frames.length < 2) return;
    live.off("message", collect);
    resolve();
  }));
  live.send(JSON.stringify({type: "auth", token: active.token, after: "9", presence: true, heartbeat: true}));
  await received;
  assert.deepEqual(frames, [{type: "auth", token, after: "9", presence: true, heartbeat: true}, {type: "heartbeat", intervalMs: 15000}]);
  live.send('{"type":"focus","item":null}');
  assert.equal((await once(live, "message"))[0].toString(), '{"type":"focus","item":null}');
  const ended = once(live, "close");
  await workspace.useLocal();
  await ended;
  assert.equal(workspace.session, undefined);
  await workspace.connect({origin, library, token, remember: true});
  const reconnect = new WebSocket(address.replace("http", "ws") + "/events");
  await once(reconnect, "open");
  reconnect.send(JSON.stringify({type: "auth", token: workspace.session.token}));
  assert.equal(JSON.parse((await once(reconnect, "message"))[0]).token, token);
  const disconnected = once(reconnect, "close");
  await Promise.all([proxy.shutdown(), disconnected]);
  assert.equal(workspace.session.draftKey, active.draftKey);
  const saved = await readFile(join(home, "shared-library.json"), "utf8");
  assert.ok(!saved.includes(token) && !saved.includes(origin));
  const restarted = hostedWorkspace(home, credentialStore);
  const restartedProxy = apiServer(() => null, {ready: async () => true, provider: null, discover: null, desktopWorkspace: restarted});
  const reopened = await listen(restartedProxy);
  try {
    await restarted.resume();
    const restored = restarted.session;
    assert.equal(restored.origin, origin);
    assert.equal(restored.draftKey, active.draftKey);
    assert.notEqual(restored.token, active.token);
    restarted.close();
    const requestCount = requests.length;
    const closing = await fetch(reopened + restored.base + "/session", {headers: {authorization: "Bearer " + restored.token}});
    await closing.body.cancel();
    assert.equal(closing.status, 503);
    assert.equal(requests.length, requestCount);
  } finally {
    restarted.close();
    await restartedProxy.shutdown();
  }
});
