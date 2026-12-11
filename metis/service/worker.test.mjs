import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {setTimeout as pause} from "node:timers/promises";
import {startHostedWorker} from "./worker.mjs";

test("hosted shutdown drains pending claims before releasing leases", {timeout: 10000}, async t => {
  const requestStarted = Promise.withResolvers(), probeStarted = Promise.withResolvers();
  const drainProbe = Promise.withResolvers(), released = Promise.withResolvers();
  const provider = createServer(() => requestStarted.resolve());
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const active = {claim: {input: {mode: "discover", question: "Research question"}}, jobs: {
    controls: {async reserve() {}},
    async release() { released.resolve(); }
  }};
  const worker = startHostedWorker([
    {id: "active", async claim() { return active; }},
    {id: "pending", async claim() { probeStarted.resolve(); await drainProbe.promise; return null; }}
  ], {concurrency: 2, discover: () => assert.fail("Cancelled inference reached the catalog"),
    provider: {model: "fixture", url: new URL("http://127.0.0.1:" + provider.address().port)}});
  t.after(async () => {
    drainProbe.resolve();
    await worker.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  });
  await Promise.all([requestStarted.promise, probeStarted.promise]);
  const stopped = worker.close();
  const result = await Promise.race([released.promise.then(() => "released"), pause(50, "pending")]);
  assert.equal(result, "pending");
  drainProbe.resolve();
  await stopped;
  await released.promise;
});
