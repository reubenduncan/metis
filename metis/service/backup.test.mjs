import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import * as Y from "yjs";
import {backup, restore} from "./backup.mjs";
import {openLibrary} from "./library.mjs";
import {fileBlobs} from "./blobs.mjs";

test("cross-engine restore preserves source identities, note state, retry receipts and bytes", {
  skip: !process.env.RESTORE_DATABASE_URL && "Set RESTORE_DATABASE_URL to a second dedicated database"
}, async t => {
  const from = process.env.DATABASE_URL, to = process.env.RESTORE_DATABASE_URL;
  const scope = randomUUID(), id = randomUUID(), requestId = randomUUID(), noteId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-backup-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const sourceFiles = join(root, "source"), restoredFiles = join(root, "destination"), archive = join(root, "backup");
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const data = {type: "book", title: "Travelling library", attachments: [{sha256: digest, name: "source.pdf"}],
    zotero: {origin: randomUUID(), key: "ABCDEFGH"}};
  const source = await openLibrary(from, scope);
  t.after(() => source.close());
  const receipt = await source.put(id, requestId, 0, data);
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "Field note");
  await source.mergeNote(noteId, Buffer.from(Y.encodeStateAsUpdate(doc)));
  await assert.rejects(backup(from, scope, sourceFiles, archive), /Referenced attachment/);
  await fileBlobs(sourceFiles, scope).put(digest, Readable.from([bytes]));
  const submission = await source.jobs.submit(randomUUID(), {mode: "summarise", sources: [{itemId: id, sha256: digest}]});
  await source.jobs.claim();
  const manifest = await backup(from, scope, sourceFiles, archive);
  assert.deepEqual(manifest.counts, {items: 1, changes: 1, notes: 1, jobs: 1, blobs: 1});
  await assert.rejects(backup(from, scope, sourceFiles, archive), {code: "EEXIST"});
  const file = join(archive, "blobs", scope, digest);
  await writeFile(file, "corrupt");
  await assert.rejects(restore(to, scope, restoredFiles, archive), /checksum mismatch/);
  await writeFile(file, bytes);
  const records = join(archive, "records.ndjson");
  const original = await readFile(records, "utf8");
  await writeFile(records, original.replaceAll("Travelling library", "Tampered library"));
  await assert.rejects(restore(to, scope, restoredFiles, archive), /verification failed/);
  await writeFile(records, original);
  await restore(to, scope, restoredFiles, archive);
  await assert.rejects(restore(to, scope, restoredFiles, archive), /contains changes/);
  const target = await openLibrary(to, scope);
  t.after(() => target.close());
  assert.equal((await target.jobs.job(submission.id)).state, "queued");
  assert.deepEqual(await target.get(id), await source.get(id));
  assert.deepEqual(await target.put(id, requestId, 0, data), receipt);
  assert.deepEqual(await target.note(noteId), await source.note(noteId));
  assert.deepEqual(await target.changes("0"), await source.changes("0"));
  assert.deepEqual(await readFile(join(restoredFiles, scope, digest)), bytes);
  const edit = await target.put(id, randomUUID(), 1, {...data, title: "Updated"});
  assert.equal(edit.cursor, "2");
});
