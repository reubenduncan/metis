import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import test from "node:test";
import {attachmentRepairs, enqueueAttachmentRepair} from "./attachment-repairs.mjs";
import {database} from "./database.mjs";
import {openLibrary} from "./library.mjs";

test("attachment repair leases survive worker loss and cannot clear a newer publication", async t => {
  const scope = randomUUID(), digest = randomBytes(32).toString("hex");
  const conn = process.env.DATABASE_URL;
  const library = await openLibrary(conn, scope);
  const sql = database(conn);
  const entries = () => sql("metis_attachment_repairs").where({library: scope});
  t.after(async () => {
    await entries().delete();
    await sql.destroy();
    await library.close();
  });
  await sql.transaction(tx => enqueueAttachmentRepair(tx, scope, digest));
  const first = attachmentRepairs(sql, scope), second = attachmentRepairs(sql, scope);
  const lost = await first.claim();
  assert.equal(lost.digest, digest);
  assert.equal(await second.claim(), null);
  await entries().update({lease_until: 0});
  const retried = await second.claim();
  assert.notEqual(retried.lease, lost.lease);
  await assert.rejects(first.complete(lost), {status: 503});
  await sql.transaction(tx => enqueueAttachmentRepair(tx, scope, digest));
  await second.complete(retried);
  const queued = await entries().first();
  assert.notEqual(queued.generation, retried.generation);
  const current = await first.claim();
  assert.equal(current.generation, queued.generation);
  await first.complete(current);
  assert.equal(await entries().first(), undefined);
});
