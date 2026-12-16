import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {hostedLiveCapacity} from "./hosted-live.mjs";

const metrics = `metis_websocket_admission_capacity{scope="gateway"} 8
metis_websocket_admission_capacity{scope="pending"} 2
metis_websocket_admission_capacity{scope="library"} 4
metis_websocket_connections{channel="events"} 0
metis_websocket_connections{channel="notes"} 0`;
const token = () => randomBytes(32).toString("hex");

async function staging(t, {denyOwner = false, isolated = false, cleanupUnavailable = false} = {}) {
  const libraries = ["west", "east"].map(shard => ({id: randomUUID(), shard, ownerToken: token()}));
  const memberships = new Map(libraries.map(library => [library.id, []]));
  const bearerSessions = new Map();
  const unrelated = {id: randomUUID(), name: "Other test account", role: "reader", expiresAt: null, revokedAt: null};
  memberships.get(libraries[0].id).push(unrelated);
  let failed = false;
  const requests = [];
  async function gateway(index) {
    const server = createServer(async (req, res) => {
      function json(status, value) {
        res.writeHead(status, {"content-type": "application/json"}).end(JSON.stringify(value));
      }
      if (req.url === "/metrics") return res.end(metrics);
      const [, scope, resource, id] = /^\/v1\/libraries\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(req.url) ?? [];
      const library = libraries.find(entry => entry.id === scope);
      if (resource === "session") {
        const member = bearerSessions.get(req.headers.authorization?.slice(7));
        if (member?.scope === scope && library && req.headers.authorization?.startsWith("Bearer ")) {
          if (isolated && member.index !== index) return json(401, {});
          return json(200, {role: member.role, id: member.id});
        }
      }
      if (!library || req.headers.authorization !== "Bearer " + library.ownerToken) return json(401, {});
      requests.push({index, method: req.method, resource, scope});
      if (resource === "session") return json(200, {role: denyOwner && index === 1 ? "editor" : "owner"});
      if (resource !== "members") return json(404, {});
      const members = memberships.get(scope);
      if (req.method === "POST") {
        const {name, role, expiresAt} = JSON.parse(Buffer.concat(await req.toArray()).toString());
        const entry = {id: randomUUID(), name, role, expiresAt, revokedAt: null};
        members.push(entry);
        if (index === 0 && role === "reader") {
          // The first gateway commits the member but loses the response and then goes offline.
          failed = true;
          req.socket.destroy();
          return;
        }
        const credential = token();
        bearerSessions.set(credential, {id: entry.id, role, index, scope});
        return json(201, {...entry, token: credential});
      }
      if (failed && (index === 0 || cleanupUnavailable)) return json(503, {});
      if (req.method === "GET") return json(200, {members});
      const revoked = members.find(entry => entry.id === id);
      if (!revoked) return json(404, {});
      revoked.revokedAt = Date.now();
      return json(200, revoked);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = "http://127.0.0.1:" + server.address().port;
    return {origin, metricsOrigin: origin, metricsToken: token()};
  }
  const gateways = await Promise.all([gateway(0), gateway(1)]);
  return {config: {gateways, libraries, rounds: 1}, memberships, requests, unrelated};
}

test("capacity setup cleans up a committed credential with a lost receipt through the other gateway", async t => {
  const {config, memberships, requests, unrelated} = await staging(t);
  await assert.rejects(hostedLiveCapacity(config), TypeError);
  const temporary = [...memberships.values()].flat().filter(member => member !== unrelated);
  assert.equal(temporary.length, 7, "The aborted issuance is not repeated");
  assert.equal(requests.filter(request => request.method === "POST").length, temporary.length);
  assert.ok(temporary.every(member => member.revokedAt !== null && member.expiresAt > Date.now()));
  assert.ok(requests.filter(request => request.method === "DELETE").every(request => request.index === 1));
  assert.equal(unrelated.revokedAt, null);
});

test("capacity setup verifies both gateway sessions before creating any members", async t => {
  const {config, requests} = await staging(t, {denyOwner: true});
  await assert.rejects(hostedLiveCapacity(config), /require an owner token/);
  assert.ok(requests.every(request => request.resource === "session"));
});

test("capacity setup detects gateways with isolated membership data before issuing readers", async t => {
  const {config, memberships, requests, unrelated} = await staging(t, {isolated: true});
  await assert.rejects(hostedLiveCapacity(config), /credential request GET \/session failed.+HTTP 401/);
  const temporary = [...memberships.values()].flat().filter(member => member !== unrelated);
  assert.deepEqual(temporary.map(member => member.role), ["editor", "editor"]);
  assert.ok(temporary.every(member => member.revokedAt !== null));
  for (const library of config.libraries) {
    const issued = requests.find(request => request.scope === library.id && request.method === "POST");
    assert.ok(requests.some(request => request.scope === library.id && request.method === "DELETE" && request.index === issued.index));
  }
});

test("when both gateways are unavailable for cleanup, issued credentials still expire and the original error survives", async t => {
  const {config, memberships, unrelated} = await staging(t, {cleanupUnavailable: true});
  await assert.rejects(hostedLiveCapacity(config), error => error instanceof AggregateError &&
    /Remaining credentials expire automatically/.test(error.message) && error.errors[0] instanceof TypeError);
  const temporary = [...memberships.values()].flat().filter(member => member !== unrelated);
  assert.ok(temporary.length > 0);
  const now = Date.now();
  assert.ok(temporary.every(member => member.expiresAt > now && member.expiresAt <= now + 30 * 60_000));
});
