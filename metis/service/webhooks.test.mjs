import assert from "node:assert/strict";
import {randomBytes, randomUUID, webcrypto} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {setTimeout as pause} from "node:timers/promises";
import {apiServer} from "./server.mjs";
import {libraryContext} from "./context.mjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {startWebhookWorker, webhookQueue, webhookTargets} from "./webhooks.mjs";

test("webhook configuration keeps target URLs and signing keys under installation control", () => {
  const id = "inbox", library = randomUUID(), key = "whsec_" + randomBytes(32).toString("base64");
  const entry = {id, library, url: "https://receiver.example/hooks/metis", secretEnv: "INBOX_KEY"};
  const env = entries => ({METIS_RESEARCH_WEBHOOKS: JSON.stringify(entries), INBOX_KEY: key});
  assert.equal(webhookTargets(env([entry])).get(id).endpoint.pathname, "/hooks/metis");
  for (const url of ["http://receiver.example/inbox", "https://user:secret@receiver.example/inbox",
    "https://receiver.example/inbox#fragment", "https://receiver.example/inbox?token=key", "file:///tmp/inbox"]) {
    assert.throws(() => webhookTargets(env([{...entry, url}])), /Invalid research webhook/);
  }
  assert.throws(() => webhookTargets(env([entry, entry])), /Invalid research webhook/);
  assert.throws(() => webhookTargets({...env([entry]), INBOX_KEY: "weak"}), /Invalid research webhook/);
});

test("terminal research changes send signed events with durable retry and owner controls", {timeout: 30000}, async t => {
  const [scope, neighbor, token, neighborToken] = Array.from({length: 4}, randomUUID);
  const received = [], workers = [];
  const firstResponse = Promise.withResolvers();
  let receiverStatus = 503, redirected = 0;
  const receiver = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString("utf8");
    if (req.url === "/redirected") { redirected++; res.writeHead(204).end(); return; }
    received.push({method: req.method, headers: req.headers, body});
    if (received.length === 1) await firstResponse.promise;
    res.writeHead(receiverStatus, receiverStatus === 307 ? {location: "/redirected"} : {"retry-after": "45"}).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const sharedKey = randomBytes(32);
  const destinations = webhookTargets({INBOX_KEY: "whsec_" + sharedKey.toString("base64"), METIS_RESEARCH_WEBHOOKS: JSON.stringify([
    {id: "inbox", library: scope, secretEnv: "INBOX_KEY", url: "http://127.0.0.1:" + receiver.address().port + "/events"}
  ])});
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const other = await openLibrary(process.env.DATABASE_URL, neighbor);
  const db = database(process.env.DATABASE_URL);
  const actor = await library.members.issue({name: "Integration editor", role: "editor"});
  const libraries = new Map([[scope, libraryContext(library, scope, tokenDigest(token), "/unused")],
    [neighbor, libraryContext(other, neighbor, tokenDigest(neighborToken), "/unused")]]);
  const server = apiServer(id => libraries.get(id), {ready: async () => true, provider: null, discover: null, targets: destinations});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    firstResponse.resolve();
    await Promise.all(workers.map(worker => worker.close()));
    await server.shutdown(); await db.destroy(); await other.close(); await library.close();
    await new Promise(resolve => receiver.close(resolve));
  });
  const send = (path, {method = "GET", body, key = randomUUID(), auth = token, id = scope} = {}) =>
    fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + id + path, {method, body: JSON.stringify(body),
      headers: {authorization: "Bearer " + auth, "content-type": "application/json", "idempotency-key": key}});
  const inbox = "/webhooks/inbox";
  const change = async (enabled, options) => send(inbox, {method: "PUT", body: {enabled}, ...options});
  const status = async () => (await (await send("/webhooks")).json()).webhooks[0];
  async function until(probe, label) {
    for (let i = 0; i < 160; i++) {
      if (await probe()) return;
      await pause(30);
    }
    assert.fail(label);
  }
  async function complete(context = library) {
    const {id} = await context.jobs.submit(randomUUID(), {mode: "discover", question: "Private unpublished question"});
    const claim = await context.jobs.claim({canDiscover: true});
    assert.equal(claim.id, id);
    assert.equal(await context.jobs.finish(claim, {findings: ["Private findings"]}), true);
    return id;
  }
  const prior = await complete();
  assert.equal((await send("/webhooks", {auth: actor.token})).status, 403);
  assert.equal((await change(true, {auth: actor.token})).status, 403);
  assert.equal((await change(true, {id: neighbor, auth: neighborToken})).status, 404);
  assert.equal((await send(inbox, {method: "PUT", body: {enabled: true, url: "http://unapproved.invalid"}})).status, 400);
  const key = randomUUID(), enabled = await change(true, {key});
  assert.equal(enabled.status, 200);
  const destination = destinations.get("inbox");
  destinations.delete("inbox");
  assert.deepEqual(await (await change(true, {key})).json(), await enabled.json());
  assert.equal((await status()).available, false);
  assert.equal((await change(true)).status, 404);
  destinations.set("inbox", destination);
  const ready = await status();
  assert.equal(ready.enabled, true);
  assert.equal(ready.pendingCursor, null);
  assert.equal(JSON.stringify(ready).includes("127.0.0.1"), false);
  await complete(other);

  const pending = await complete();
  const cancelled = await library.jobs.submit(randomUUID(), {mode: "discover", question: "Another private question"});
  assert.equal((await send("/jobs/" + cancelled.id, {method: "DELETE"})).status, 200);
  const queue = webhookQueue(library.webhooks, scope, destinations);
  const start = () => {
    const worker = startWebhookWorker([queue], destinations);
    workers.push(worker);
    return worker;
  };
  start(); start();
  await until(() => received.length === 1, "Expected a single in-flight delivery");
  const inFlight = await status();
  assert.equal(inFlight.attempts, 1);
  assert.ok(inFlight.retryAt > Date.now());
  assert.equal((await send(inbox + "/retry", {method: "POST"})).status, 409);
  firstResponse.resolve();
  await until(async () => (await status()).lastStatus === 503, "Expected first delivery failure");
  const failed = await status();
  assert.equal(failed.attempts, 1);
  assert.ok(failed.retryAt >= Date.now() + 40_000);
  assert.equal(received.length, 1);
  assert.equal(JSON.parse(received[0].body).data.jobId, pending);
  assert.notEqual(prior, pending);
  await Promise.all(workers.map(worker => worker.close()));

  receiverStatus = 307;
  assert.equal((await send(inbox + "/retry", {method: "POST"})).status, 200);
  const worker = start();
  await until(async () => (await status()).lastStatus === 307, "Expected redirect to be recorded");
  assert.equal(redirected, 0);
  assert.equal(received.length, 2);
  // Exhaust the next attempt with a receiver error without waiting through hours of backoff.
  await worker.close();
  await db("metis_webhook_subscriptions").where({library: scope, id: "inbox"}).update({attempts: 6, retry_at: 0});
  receiverStatus = 503;
  const pausedWorker = start();
  await until(async () => (await status()).paused, "Expected retry exhaustion to pause the destination");
  assert.equal(received.length, 3);
  await pausedWorker.close();

  receiverStatus = 204;
  assert.equal((await send(inbox + "/retry", {method: "POST"})).status, 200);
  const replacement = start();
  await until(async () => received.length === 5 && (await status()).pendingCursor === null, "Expected deliveries to resume in order");
  const first = received[0];
  for (const delivery of received.slice(0, 4)) {
    assert.equal(delivery.method, "POST");
    assert.equal(delivery.headers["webhook-id"], first.headers["webhook-id"]);
    assert.equal(delivery.body, first.body);
    assert.doesNotMatch(delivery.body, /private/i);
    const timestamp = delivery.headers["webhook-timestamp"];
    const bytes = Buffer.from(`${delivery.headers["webhook-id"]}.${timestamp}.${delivery.body}`);
    const signature = Buffer.from(delivery.headers["webhook-signature"].split(",")[1], "base64");
    const verifier = await webcrypto.subtle.importKey("raw", sharedKey, {name: "HMAC", hash: "SHA-256"}, false, ["verify"]);
    assert.equal(await webcrypto.subtle.verify("HMAC", verifier, signature, bytes), true);
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 30);
  }
  assert.notEqual(received[4].headers["webhook-id"], first.headers["webhook-id"]);
  assert.equal(JSON.parse(received[4].body).data.jobId, cancelled.id);
  assert.equal(JSON.parse(received[4].body).data.state, "cancelled");
  assert.equal((await change(false)).status, 200);
  await complete();
  assert.equal(await queue.claim(), null);
  await replacement.close();
});
