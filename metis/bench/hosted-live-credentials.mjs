import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {uuid} from "../service/errors.mjs";

async function memberRequest(gateway, library, path, method, body, credential = library.ownerToken) {
  const route = gateway.origin + "/v1/libraries/" + library.id + path;
  const response = await fetch(route, {method, redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: {authorization: "Bearer " + credential, "content-type": "application/json"}, body: JSON.stringify(body)});
  if (response.status !== (method === "POST" ? 201 : 200)) {
    await response.body?.cancel();
    throw new Error(`Benchmark credential request ${method} ${path} failed for library ${library.id} with HTTP ${response.status}`);
  }
  return response.json();
}

async function throughAvailableGateway(gateways, call) {
  const failures = [];
  for (const gateway of gateways) {
    try { return {gateway, value: await call(gateway)}; }
    catch (error) { failures.push(error); }
  }
  throw new AggregateError(failures, "The benchmark could not reach the library on either gateway");
}

export function temporaryLiveMembers(expiresAt) {
  assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > Date.now(), "Set a future benchmark credential expiry");
  const prefix = "Metis capacity drill " + randomUUID() + " ";
  const attempted = new Map();
  const stats = {readersIssued: 0, editorsIssued: 0, revoked: 0, expiresAt};
  let next = 0;

  async function issue(gateway, library, role) {
    attempted.set(library, gateway);
    const name = prefix + role + " " + ++next;
    // Issuing bearer credentials cannot be retried. Cleanup lists the run's
    // members even when the gateway commits a request and loses its response.
    const member = await memberRequest(gateway, library, "/members", "POST", {name, role, expiresAt});
    assert.deepEqual([member.name, member.role, member.expiresAt, member.revokedAt], [name, role, expiresAt, null]);
    assert.ok(/^[a-f0-9]{64}$/.test(member.token ?? ""), "Expected a benchmark member bearer token");
    if (role === "reader") stats.readersIssued++;
    else stats.editorsIssued++;
    return {id: uuid(member.id), token: member.token};
  }

  return {
    stats,
    async checkOwner(gateways, library) {
      await Promise.all(gateways.map(async gateway => {
        const session = await memberRequest(gateway, library, "/session", "GET");
        assert.equal(session.role, "owner", "Temporary benchmark credentials require an owner token from each dedicated library");
      }));
    },
    async prepare(gateway, alternate, library, readers) {
      const editor = await issue(gateway, library, "editor");
      const confirmed = await memberRequest(alternate, library, "/session", "GET", undefined, editor.token);
      assert.ok(confirmed.id === editor.id && confirmed.role === "editor", "Both gateways must accept the same new editor credential");
      const readerTokens = [];
      for (let i = 0; i < readers; i++) readerTokens.push((await issue(gateway, library, "reader")).token);
      return {editorToken: editor.token, readerTokens};
    },
    async revoke(gateways, library, departed) {
      const issuing = attempted.get(library);
      if (!issuing) return;
      const priority = departed ? gateways.find(gateway => gateway !== departed) : issuing;
      let preferred = [priority, ...gateways.filter(gateway => gateway !== priority)];
      const listing = await throughAvailableGateway(preferred, gateway => memberRequest(gateway, library, "/members", "GET"));
      if (listing.gateway !== preferred[0]) preferred = [listing.gateway, preferred[0]];
      for (const member of listing.value.members) {
        if (member.revokedAt != null || !member.name.startsWith(prefix)) continue;
        const id = uuid(member.id);
        const {gateway} = await throughAvailableGateway(preferred, async gateway => {
          const revoked = await memberRequest(gateway, library, "/members/" + id, "DELETE");
          assert.ok(revoked.id === id && Number.isSafeInteger(revoked.revokedAt), "Expected a benchmark credential revocation");
        });
        if (gateway !== preferred[0]) preferred = [gateway, preferred[0]];
        stats.revoked++;
      }
    }
  };
}
