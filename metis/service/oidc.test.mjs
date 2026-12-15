import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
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
  await assert.rejects(library.patch(item, randomUUID(), 1, {title: "Late edit"}, actor),
    {status: 403, details: {code: "session-ended"}});

  await library.members.revoke(member.id);
  assert.equal((await request(second, scope, "/session")).status, 401);
  assert.equal((await (await fetch(primary + "/auth/session", {headers: {cookie: second.cookie}})).json()).member, member.id);
  assert.equal((await finish(await start(scope))).headers.get("location"), "/?signIn=denied");
  assert.equal((await (await enroll(scope)).json()).id, member.id);
  assert.equal((await request(second, scope, "/session")).status, 401);
  assert.equal((await signedIn(scope)).member, member.id);
});

test("a desktop handoff binds its loopback address and proof and is consumed across gateways", {timeout: 20000}, async t => {
  const identity = await testIssuer(t);
  const [scope, other, owner] = Array.from({length: 3}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const unrelated = await openLibrary(process.env.DATABASE_URL, other);
  const contexts = new Map([[scope, libraryContext(library, scope, tokenDigest(owner), "/tmp")],
    [other, libraryContext(unrelated, other, tokenDigest(owner), "/tmp")]]);
  const publicOrigin = "http://127.0.0.1:49153";
  const settings = oidcSettings(identity.settings(publicOrigin));
  const servers = [0, 1].map(() => apiServer(id => contexts.get(id), {ready: async () => true, provider: null, discover: null, identitySettings: settings}));
  await Promise.all(servers.map(async server => { server.listen(0, "127.0.0.1"); await once(server, "listening"); }));
  const [primary, secondary] = servers.map(server => "http://127.0.0.1:" + server.address().port);
  let feed;
  t.after(async () => {
    feed?.terminate();
    await Promise.all(servers.map(server => server.shutdown()));
    await Promise.all([library.close(), unrelated.close()]);
  });
  const member = await library.members.issue({name: "Desktop collaborator", role: "editor", subject: identity.state.subject}, settings.issuer);
  const secret = () => randomBytes(32).toString("base64url");
  const verifier = secret(), state = secret(), redirect = "http://127.0.0.1:51874/metis-sign-in";
  const path = "/v1/libraries/" + scope;
  const begin = (override = {}) => fetch(primary + "/auth/desktop/start?" + new URLSearchParams({library: scope, state,
    redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), ...override}), {redirect: "manual"});
  for (const target of ["https://other.example/metis-sign-in", "http://localhost:51874/metis-sign-in", redirect + "?target=https://other.example"]) {
    assert.equal((await begin({redirect_uri: target})).status, 400);
  }
  const start = await begin();
  assert.equal(start.status, 303);
  const authorized = await fetch(start.headers.get("location"), {redirect: "manual"});
  const returned = new URL(authorized.headers.get("location"));
  const cookie = start.headers.getSetCookie()[0].split(";", 1)[0];
  const callback = await fetch(secondary + returned.pathname + returned.search, {headers: {cookie}, redirect: "manual"});
  assert.equal(callback.status, 303);
  assert.ok(callback.headers.getSetCookie().every(header => !header.startsWith("__Host-metis-session=")));
  const native = new URL(callback.headers.get("location"));
  assert.equal(native.origin + native.pathname, redirect);
  assert.equal(native.searchParams.get("state"), state);
  const code = native.searchParams.get("code");
  assert.equal(native.searchParams.get("token"), null);
  const exchange = (gateway, change = {}) => fetch(gateway + "/auth/desktop/exchange", {
    method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code, verifier, redirect, state, ...change})
  });
  for (const change of [{verifier: secret()}, {state: secret()}, {redirect: redirect.replace("51874", "51875")}]) {
    assert.equal((await exchange(primary, change)).status, 401);
  }
  const responses = await Promise.all([exchange(primary), exchange(secondary)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 403]);
  const {token} = await responses.find(response => response.ok).json();
  assert.match(token, /^msd_[a-f0-9]{64}$/);
  const headers = {authorization: "Bearer " + token};
  assert.deepEqual(await (await fetch(secondary + path + "/session", {headers})).json(),
    {id: member.id, name: member.name, role: "editor"});
  assert.equal((await fetch(primary + "/v1/libraries/" + other + "/session", {headers})).status, 401);
  assert.equal((await fetch(primary + path + "/session", {headers: {authorization: "Bearer " + token.slice(4)}})).status, 401);
  feed = new WebSocket(secondary.replace("http:", "ws:") + path + "/events");
  await once(feed, "open");
  feed.send(JSON.stringify({type: "auth", token}));
  assert.equal(JSON.parse((await once(feed, "message"))[0]).type, "ready");
  const closed = once(feed, "close");
  assert.equal((await fetch(primary + "/auth/desktop/sign-out", {method: "POST", headers: {...headers, "content-type": "application/json"},
    body: JSON.stringify({library: scope})})).status, 204);
  assert.equal((await closed)[0], 1008);
  assert.equal((await fetch(secondary + path + "/session", {headers})).status, 401);
  assert.equal((await exchange(secondary)).status, 403);
});
