import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {watchChanges} from "./change-watch.mjs";

const connection = {origin: "https://metis.example.test", library: randomUUID(), token: "reader".repeat(8)};

test("a follower keeps large cursors exact and validates the entire page before yielding", async () => {
  const after = "9007199254740992";
  const first = {cursor: "9007199254740993", id: randomUUID(), revision: 1};
  const second = {...first, cursor: "9007199254740994", revision: 2};
  const client = {...connection, fetch: async (url, options) => {
    assert.equal(url.pathname, `/v1/libraries/${connection.library}/changes`);
    assert.equal(url.searchParams.get("after"), after);
    assert.equal(options.headers.authorization, "Bearer " + connection.token);
    return Response.json({changes: [first, second]});
  }};
  const feed = watchChanges(client, {after});
  assert.deepEqual((await feed.next()).value, first);
  assert.deepEqual((await feed.next()).value, second);
  await feed.return();
  const broken = watchChanges({...client, fetch: async () => Response.json({changes: [first, first]})}, {after});
  await assert.rejects(broken.next(), /missing cursor 9007199254740994/);
});

test("a follower closes an outstanding request when cancelled and surfaces terminal responses", async () => {
  const {promise: started, resolve: begin} = Promise.withResolvers();
  const stop = new AbortController();
  const client = {...connection, fetch: async (_url, {signal}) => {
    begin();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
  }};
  const pending = watchChanges(client, {after: "0", signal: stop.signal}).next();
  await started;
  stop.abort();
  assert.deepEqual(await pending, {value: undefined, done: true});

  for (const status of [401, 409, 307]) {
    const feed = watchChanges({...connection, fetch: async (_url, options) => {
      assert.equal(options.redirect, "manual");
      return Response.json({error: "Change feed ended", details: {cursor: "42"}}, {status});
    }}, {after: "42"});
    await assert.rejects(feed.next(), {message: "Change feed ended", status, details: {cursor: "42"}});
  }
});
