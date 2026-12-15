import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {changeResourceUri} from "../../agents/live.mjs";
import {buildRevisionHeader} from "../../service/build-revision.mjs";
import {regionHeader} from "./read-continuity.mjs";

export async function openAgentProbe({edge, library, credential, region, deadline, verifyBuild}) {
  const {Client, StreamableHTTPClientTransport} = await import("@modelcontextprotocol/client");
  const uri = changeResourceUri(library);
  const client = new Client({name: "metis-regional-drill", version: "1.0.0"}, {versionNegotiation: {mode: "modern"}});
  const budget = () => ({timeout: Math.max(1, Math.ceil(Math.min(8000, deadline - performance.now())))});
  const pending = Promise.withResolvers();
  client.setNotificationHandler("notifications/resources/updated", ({params}) => {
    pending.resolve({uri: params.uri, received: performance.now()});
  });
  const transport = new StreamableHTTPClientTransport(new URL("/v1/libraries/" + library + "/mcp", edge), {
    requestInit: {headers: {authorization: "Bearer " + credential}},
    async fetch(input, init) {
      // Limit the time to receive headers without limiting the lifetime of the SSE stream.
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), 8000);
      try {
        const signal = init?.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
        const response = await fetch(input, {...init, signal, redirect: "error", cache: "no-store"});
        try {
          if (response.ok) {
            assert.equal(response.headers.get(regionHeader), region, "MCP traffic did not reach the expected region " + region);
            verifyBuild(response.headers.get(buildRevisionHeader), "MCP " + edge);
          }
        } catch (error) {
          await response.body?.cancel().catch(() => {});
          throw error;
        }
        return response;
      } finally { clearTimeout(timer); }
    }
  });
  try {
    await client.connect(transport, budget());
    async function readCursor() {
      const {contents} = await client.readResource({uri}, {...budget(), cacheMode: "bypass"});
      const cursor = JSON.parse(contents[0].text).cursor;
      assert.match(cursor, /^\d+$/);
      return cursor;
    }
    const cursor = await readCursor();
    const subscription = await client.listen({resourceSubscriptions: [uri]}, budget());
    assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, [uri]);
    return {
      cursor,
      closed: subscription.closed.then(() => performance.now()),
      close: () => client.close(),
      async replay(after) {
        const through = await readCursor();
        const receipts = [];
        let next = after;
        while (next !== null) {
          const result = await client.callTool({name: "list_library_changes", arguments: {after: next, through}}, undefined, budget());
          assert.ok(!result.isError, "MCP change replay failed in " + region);
          const page = result.structuredContent;
          assert.equal(page.through, through);
          let last = BigInt(next);
          for (const change of page.changes) assert.equal(change.cursor, String(++last));
          if (page.next === null) assert.equal(String(last), through);
          else {
            assert.ok(last > BigInt(next) && last < BigInt(through));
            assert.equal(page.next, String(last));
          }
          receipts.push(...page.changes);
          next = page.next;
        }
        return receipts;
      },
      async notificationMs(since) {
        const timeout = new AbortController();
        try {
          const received = await Promise.race([pending.promise, subscription.closed.then(() => null),
            delay(8000, null, {ref: false, signal: timeout.signal})]);
          assert.ok(received, "MCP change notification did not arrive in " + region);
          assert.equal(received.uri, uri);
          assert.ok(received.received >= since, "MCP notification arrived before the canary write in " + region);
          return Math.round(received.received - since);
        } finally { timeout.abort(); }
      }
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
