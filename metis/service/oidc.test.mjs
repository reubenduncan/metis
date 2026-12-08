import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {WebSocket} from "ws";
import {testIssuer} from "../fixtures/oidc-provider.mjs";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {oidcSettings} from "./oidc.mjs";
import {apiServer} from "./server.mjs";

test("institutional sign-in uses explicit roles across gateways and ends revoked browser sessions", {timeout: 20000}, async t => {
  const issuer = await testIssuer(t);
  const [scope, other, owner, item] = Array.from({length: 4}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const unrelated = await openLibrary(process.env.DATABASE_URL, other);
  const contexts = new Map([[scope, libraryContext(library, scope, tokenDigest(owner), "/tmp")],
    [other, libraryContext(unrelated, other, tokenDigest(owner), "/tmp")]]);
  const servers = [], sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await Promise.all(servers.map(server => server.shutdown()));
    await Promise.all([library.close(), unrelated.close()]);
  });
  const publicOrigin = "http://127.0.0.1:49152";
  async function apiListen() {
    // The public callback always returns to the same origin, even behind another gateway.
    const resolve = id => contexts.get(id);
    const settings = issuer.settings(publicOrigin);
    const identitySettings = oidcSettings(settings);
    const server = apiServer(resolve, {ready: async () => true, provider: null, discover: null, identitySettings});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    const address = "http://127.0.0.1:" + server.address().port;
    return address;
  }
  const primary = await apiListen(), secondary = await apiListen();
  const path = id => "/v1/libraries/" + id;
  const ownerAuth = {authorization: "Bearer " + owner, "content-type": "application/json"};
  const body = {name: "Institutional editor", role: "editor", subject: issuer.state.subject};
  async function enroll(id, input = body) {
    return fetch(primary + path(id) + "/members", {method: "POST", headers: ownerAuth, body: JSON.stringify(input)});
  }
  const enrollment = await enroll(scope);
  assert.equal(enrollment.status, 201);
  const member = await enrollment.json();
  assert.equal(member.institutional, true);
  assert.equal(member.token, undefined);
  assert.equal(member.subject, undefined);
  assert.equal((await enroll(scope)).status, 409);
  assert.equal((await enroll(other, {...body, role: "reader"})).status, 201);

  async function start(id) {
    const start = await fetch(primary + "/auth/start", {method: "POST", headers: {origin: publicOrigin, "content-type": "application/json"},
      body: JSON.stringify({library: id})});
    assert.equal(start.status, 200);
    const transaction = start.headers.getSetCookie()[0];
    assert.match(transaction, /; Secure; HttpOnly; SameSite=Lax/);
    const authorized = await fetch((await start.json()).location, {redirect: "manual"});
    return {callback: new URL(authorized.headers.get("location")), cookie: transaction.split(";", 1)[0]};
  }
  async function finish({callback, cookie}) {
    return fetch(secondary + callback.pathname + callback.search, {headers: {cookie}, redirect: "manual"});
  }
  const invalid = await start(scope);
  invalid.callback.searchParams.set("state", "unexpected");
  assert.equal((await finish(invalid)).headers.get("location"), "/?signIn=failed");
  assert.equal(issuer.state.exchanges, 0);
  for (const altered of ["nonce", "signature"]) {
    issuer.state.altered = altered;
    assert.equal((await finish(await start(scope))).headers.get("location"), "/?signIn=failed");
  }
  issuer.state.altered = null;
  issuer.state.subject = "unenrolled-account";
  assert.equal((await finish(await start(scope))).headers.get("location"), "/?signIn=denied");
  issuer.state.subject = body.subject;

  async function signedIn(id) {
    const result = await finish(await start(id));
    assert.equal(result.headers.get("location"), "/");
    const raw = result.headers.getSetCookie().find(header => header.startsWith("__Host-metis-session="));
    assert.match(raw, /; Secure; HttpOnly; SameSite=Strict/);
    const cookie = raw.split(";", 1)[0];
    const here = await (await fetch(primary + "/auth/session", {headers: {cookie}})).json();
    assert.equal(here.library, id);
    return {cookie, id: here.sessionId, member: here.member};
  }
  const ticket = await signedIn(scope), second = await signedIn(scope), reader = await signedIn(other);
  function request(ticket, id, resource, options = {}) {
    return fetch(primary + path(id) + resource, {...options, headers: {origin: publicOrigin, cookie: ticket.cookie,
      "x-metis-session": ticket.id, ...options.headers}});
  }
  assert.equal(ticket.member, member.id);
  assert.deepEqual(await (await request(ticket, scope, "/session")).json(), {id: member.id, name: body.name, role: "editor"});
  assert.equal((await request(ticket, other, "/session")).status, 401);
  assert.equal((await request(ticket, scope, "/session", {headers: {"x-metis-session": second.id}})).status, 401);
  assert.equal((await request(ticket, scope, "/session", {headers: {cookie: ""}})).status, 401);
  const mutation = {method: "PUT", headers: {"content-type": "application/json", "idempotency-key": randomUUID()},
    body: JSON.stringify({baseRevision: 0, data: {type: "book", title: "Institutional notes"}})};
  assert.equal((await request(ticket, scope, "/items/" + item, {...mutation, headers: {...mutation.headers, origin: "https://outside.example"}})).status, 401);
  assert.equal((await request(reader, other, "/items/" + item, mutation)).status, 403);
  assert.equal((await request(ticket, scope, "/items/" + item, mutation)).status, 200);

  async function socket(resource, origin = publicOrigin) {
    const peer = new WebSocket(secondary.replace("http:", "ws:") + path(scope) + resource,
      {origin, headers: {cookie: ticket.cookie}});
    sockets.push(peer);
    const closed = once(peer, "close");
    closed.catch(() => {});
    await once(peer, "open");
    const frame = once(peer, "message");
    frame.catch(() => {});
    peer.send(JSON.stringify({type: "auth", sessionId: ticket.id}));
    return {closed, frame};
  }
  const foreignSocket = await socket("/events", "https://outside.example");
  assert.equal((await foreignSocket.closed)[0], 1008);
  const feed = await socket("/events"), note = await socket("/notes/" + item);
  assert.equal(JSON.parse((await feed.frame)[0]).type, "ready");
  assert.equal(JSON.parse((await note.frame)[0]).type, "snapshot");
  const actor = await library.members.authenticateSession(ticket.id, oidcSettings(issuer.settings(publicOrigin)).issuer);
  const ended = await fetch(primary + "/auth/sign-out", {method: "POST", headers: {origin: publicOrigin, cookie: ticket.cookie,
    "x-metis-session": ticket.id}});
  assert.equal(ended.status, 204);
  assert.deepEqual((await Promise.all([feed.closed, note.closed])).map(frame => frame[0]), [1008, 1008]);
  assert.equal((await request(ticket, scope, "/session")).status, 401);
  assert.equal((await request(second, scope, "/session")).status, 200);
  await assert.rejects(library.patch(item, randomUUID(), 1, {title: "Late edit"}, actor), {status: 403});

  await library.members.revoke(member.id);
  assert.equal((await request(second, scope, "/session")).status, 401);
  assert.equal((await (await fetch(primary + "/auth/session", {headers: {cookie: second.cookie}})).json()).member, member.id);
  assert.equal((await finish(await start(scope))).headers.get("location"), "/?signIn=denied");
  assert.equal((await (await enroll(scope)).json()).id, member.id);
  assert.equal((await request(second, scope, "/session")).status, 401);
  assert.equal((await signedIn(scope)).member, member.id);
});
