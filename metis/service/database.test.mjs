import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import test from "node:test";
import {libraryContext} from "./context.mjs";
import {database, databaseUnavailable} from "./database.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("a closed database connection makes attachment range reads retryable", async t => {
  const scope = randomUUID(), token = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const db = database(process.env.DATABASE_URL);
  const root = await mkdtemp(join(tmpdir(), "metis-attachment-connection-"));
  const context = libraryContext(library, scope, tokenDigest(token), root);
  let mode = "healthy", closedConnection;
  const server = apiServer(async id => {
    if (id !== scope) return null;
    // Pin the closed socket to reproduce the query that already acquired it
    // from the pool when the connection was closed.
    const query = db("metis_libraries").where({id}).first(mode === "invalid query" ? "invalid_metis_test_column" : "id");
    if (mode === "closed") query.connection(closedConnection);
    await query;
    return context;
  }, {ready: async () => true, provider: null, discover: null});
  t.after(async () => {
    await server.shutdown();
    await Promise.all([library.close(), db.destroy()]);
    await rm(root, {recursive: true, force: true});
  });
  closedConnection = await db.client.acquireRawConnection();
  await db.client.destroyRawConnection(closedConnection);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const bytes = Buffer.from("A PDF range held by the active attachment store");
  const digest = createHash("sha256").update(bytes).digest("hex");
  await context.blobs.put(digest, Readable.from([bytes]));
  const url = `http://127.0.0.1:${server.address().port}/v1/libraries/${scope}/blobs/${digest}`;
  const request = () => fetch(url, {headers: {authorization: "Bearer " + token, range: "bytes=2-12"}});
  async function checkRange() {
    const response = await request();
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("etag"), '"' + digest + '"');
    assert.equal(response.headers.get("content-range"), `bytes 2-12/${bytes.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(2, 13));
  }
  await checkRange();
  mode = "closed";
  const interrupted = await request();
  assert.equal(interrupted.status, 503);
  assert.equal(interrupted.headers.get("retry-after"), "1");
  assert.deepEqual(await interrupted.json(), {error: "Library database is temporarily unavailable"});
  mode = "invalid query";
  const invalid = await request();
  assert.equal(invalid.status, 500);
  assert.equal(invalid.headers.get("retry-after"), null);
  assert.deepEqual(await invalid.json(), {error: "Internal service error"});
  mode = "healthy";
  await checkRange();
});

test("a write rejected by a read-only SQL session is retryable on both engines", async t => {
  const scope = randomUUID();
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const db = database(process.env.DATABASE_URL);
  t.after(() => Promise.all([library.close(), db.destroy()]));
  await assert.rejects(db.transaction(tx => tx("metis_libraries").where({id: scope}).update({cursor: "0"}), {readOnly: true}),
    error => {
      assert.equal(error.sqlState ?? error.code, "25006");
      assert.equal(databaseUnavailable(error), true);
      return true;
    });
});
