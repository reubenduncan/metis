import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {pendingLibraryRestore} from "./library-transfer.mjs";
import {findMysql} from "./mysql-distribution.mjs";
import {replaceProfileFile} from "./profile.mjs";
import {startDesktop} from "./runtime.mjs";

function request(runtime, resource, options = {}) {
  return fetch(runtime.url + "/v1/libraries/" + runtime.library + resource, {...options,
    headers: {authorization: "Bearer " + runtime.token, ...options.headers}});
}

test("desktop transfers a verified library into an empty profile and recovers across restart", {timeout: 120000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-desktop-transfer-"));
  const basedir = process.env.METIS_MYSQL_HOME;
  const distribution = basedir ? await findMysql(basedir) : {};
  const options = {basedir, binary: process.env.METIS_MYSQLD ?? distribution.binary ?? "mysqld",
    messages: process.env.METIS_MYSQL_MESSAGES ?? distribution.messages};
  const sourcePath = join(root, "source"), destinationPath = join(root, "destination");
  const archive = join(root, "archive"), damaged = join(root, "damaged"), otherLibrary = join(root, "other-library");
  let source, destination;
  t.after(async () => {
    await Promise.allSettled([source?.close(), destination?.close()]);
    await rm(root, {recursive: true, force: true});
  });
  source = await startDesktop({...options, profile: sourcePath});
  destination = await startDesktop({...options, profile: destinationPath});
  const sourceId = source.library, sourceToken = source.token;
  const originalDestination = destination.library, destinationToken = destination.token;
  const item = randomUUID(), revisionKey = randomUUID();
  const pdf = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = createHash("sha256").update(pdf).digest("hex");
  assert.equal((await request(source, "/blobs/" + digest, {method: "PUT", body: pdf})).status, 200);
  const mutation = {method: "PUT", headers: {"content-type": "application/json", "idempotency-key": revisionKey},
    body: JSON.stringify({baseRevision: 0, data: {type: "book", title: "Portable desktop source", DOI: "10.5555/desktop-transfer",
      attachments: [{sha256: digest, name: "Portable.pdf"}]}})};
  const saved = await request(source, "/items/" + item, mutation);
  assert.equal(saved.status, 200);
  const receipt = await saved.json();
  const captured = await source.backup(archive);
  assert.equal(captured.scope, sourceId);
  assert.ok(!(await readFile(join(archive, "records.ndjson"), "utf8")).includes(sourceToken));
  await assert.rejects(source.restore(archive), /Destination library contains changes/);
  await destination.backup(otherLibrary);
  await assert.rejects(source.restore(otherLibrary), /Destination library contains changes/);
  assert.equal((await request(source, "/items/" + item)).status, 200);
  await source.close();
  source = null;

  await cp(archive, damaged, {recursive: true});
  await writeFile(join(damaged, "blobs", sourceId, digest), "different file");
  await assert.rejects(destination.restore(damaged), /checksum mismatch/);
  assert.equal(await pendingLibraryRestore(destinationPath), null);
  assert.equal((await request(destination, "/items")).status, 200);
  await destination.close();
  destination = null;
  await replaceProfileFile(join(destinationPath, "pending-library-restore.json"),
    {id: randomUUID(), previous: originalDestination, library: sourceId});
  destination = await startDesktop({...options, profile: destinationPath});
  assert.equal(await pendingLibraryRestore(destinationPath), null);
  assert.equal(destination.library, originalDestination);

  await destination.restore(archive);
  assert.equal((await pendingLibraryRestore(destinationPath)).library, sourceId);
  await destination.close();
  destination = await startDesktop({...options, profile: destinationPath});
  assert.equal(await pendingLibraryRestore(destinationPath), null);
  assert.equal(destination.library, sourceId);
  assert.equal(destination.token, destinationToken);
  assert.equal((await request({...destination, token: sourceToken}, "/items/" + item)).status, 401);
  assert.deepEqual(await (await request(destination, "/items/" + item, mutation)).json(), receipt);
  const stored = await request(destination, "/blobs/" + digest);
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), pdf);
});
