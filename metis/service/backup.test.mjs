import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {cp, mkdtemp, readFile, rename, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import * as Y from "yjs";
import {backup, restore} from "./backup.mjs";
import {openLibrary} from "./library.mjs";
import {database} from "./database.mjs";
import {fileBlobs} from "./blobs.mjs";
import {tokenDigest} from "./members.mjs";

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
  const data = {type: "book", DOI: "10.5555/portable.backup", ISBN: "9780306406157", tags: ["Restored"], title: "Travelling library",
    publisher: "Archive Editions", author: [{family: "García"}], attachments: [{sha256: digest, name: "source"}],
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
  const claim = await source.jobs.claim();
  const extraction = await source.jobs.submit(randomUUID(), {mode: "extract", sources: [{itemId: id, sha256: digest}]});
  const reader = await source.members.issue({name: "Researcher", role: "reader"});
  const retired = await source.members.issue({name: "Former collaborator", role: "editor"});
  await source.members.revoke(retired.id);
  const issuer = "https://id.example/oidc", subject = "archive-researcher";
  const institutional = await source.members.issue({name: "Institutional researcher", role: "reader", subject}, issuer);
  const previousSession = await source.members.openInstitution(issuer, subject, Date.now() + 60000);
  const collection = randomUUID(), child = randomUUID();
  await source.collections.put(collection, randomUUID(), {baseRevision: 0, name: "Research"});
  await source.collections.put(child, randomUUID(), {baseRevision: 0, name: "Field studies", parent: collection});
  await source.collections.membership(child, id, randomUUID(), true);
  const mark = randomUUID();
  await source.annotations.write(id, mark, randomUUID(), {baseRevision: 0, attachment: digest,
    page: 1, kind: "page-note", comment: "Keep after restore"});
  const researchPolicy = {inference: "local", externalDiscovery: false, dailyRequests: 5};
  await source.jobs.controls.set(randomUUID(), researchPolicy);
  await source.jobs.controls.reserve(claim, {provider: {url: new URL("http://127.0.0.1/")}});
  const oldReference = randomUUID(), earlierReference = randomUUID(), packageKey = randomUUID();
  const earlierDoi = "10.5555/portable.earlier", earlierFingerprint = createHash("sha256").update(earlierDoi).digest("hex");
  const packageRecord = {id: oldReference, type: "book", title: "Original title", DOI: data.DOI};
  const imported = await source.importReferencePackage(packageKey, "d".repeat(64), packageRecord, [], undefined, {
    aliases: [earlierReference], aliasIdentifiers: [{id: earlierReference, kind: "doi", value: earlierFingerprint}]
  });
  assert.equal(imported.id, id);
  assert.equal(imported.matchedBy, "doi");
  const manifest = await backup(from, scope, sourceFiles, archive);
  assert.deepEqual(manifest.counts, {items: 1, reference_aliases: 2, reference_alias_identifiers: 2, annotations: 1, collections: 2,
    collection_items: 1, changes: 10, notes: 1, jobs: 2, research_controls: 1, webhook_subscriptions: 0, members: 3, blobs: 1});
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
  assert.equal((await target.members.authenticate(reader.token)).id, reader.id);
  assert.equal(await target.members.authenticate(retired.token), null);
  assert.equal(await target.members.authenticateSession(tokenDigest(previousSession.token), issuer), null);
  const nextSession = await target.members.openInstitution(issuer, subject, Date.now() + 60000);
  assert.equal((await target.members.authenticateSession(tokenDigest(nextSession.token), issuer)).id, institutional.id);
  assert.equal((await target.jobs.job(submission.id)).state, "queued");
  assert.deepEqual(await target.jobs.controls.read(), await source.jobs.controls.read());
  assert.equal((await target.jobs.controls.read()).usage.attempts, 1);
  assert.deepEqual(await target.changes("0"), await source.changes("0"));
  assert.deepEqual((await target.jobs.list()).jobs.map(job => job.id).sort(), [submission.id, extraction.id].sort());
  assert.equal((await target.jobs.claim({localOnly: true})).id, extraction.id);
  assert.deepEqual(await target.get(id), await source.get(id));
  assert.deepEqual(await target.resolveReferenceLink(oldReference), {id, matchedBy: "alias"});
  assert.deepEqual(await target.resolveReferenceLink(randomUUID(), null, null, {doi: earlierDoi}), {id, matchedBy: "alias"});
  assert.deepEqual(await target.importReferencePackage(packageKey, "d".repeat(64), packageRecord, []), imported);
  assert.deepEqual(await target.receipt(requestId), receipt);
  assert.deepEqual(await target.put(id, requestId, 0, data), receipt);
  assert.deepEqual(await target.note(noteId), await source.note(noteId));
  assert.deepEqual(await readFile(join(restoredFiles, scope, digest)), bytes);
  const edit = await target.put(id, randomUUID(), 1, {...data, title: "Updated"});
  assert.equal(edit.cursor, "12");
  assert.deepEqual(await target.annotations.list(id, {attachment: digest, page: 1}),
    await source.annotations.list(id, {attachment: digest, page: 1}));
  assert.deepEqual(await target.collections.list(), await source.collections.list());
  assert.deepEqual(await target.collections.forItem(id), [child]);
  assert.deepEqual((await target.list(null, "", {collection: child, tag: "restored"})).items.map(item => item.id), [id]);
  const matched = await target.capture(randomUUID(), {type: "book", title: "Preserve the current title", DOI: "10.5555/PORTABLE.BACKUP"});
  assert.equal(matched.id, id);
  assert.equal(matched.created, false);
  assert.equal((await target.get(id)).data.title, "Updated");
  const transferredId = randomUUID();
  const book = [{id: transferredId, type: "book", title: "Imported copy", ISBN: "0306406152"}];
  const relinked = (await target.citationLinks(new Map([[transferredId, book]]))).get(transferredId);
  assert.equal(relinked.item.id, id);
  assert.equal(relinked.matchedBy, "isbn");
  assert.deepEqual((await target.list(null, "garcia edit", {mode: "metadata"})).items.map(item => item.id), [id]);

  const legacyScope = randomUUID(), legacyArchive = join(root, "legacy");
  await cp(archive, legacyArchive, {recursive: true});
  await rename(join(legacyArchive, "blobs", scope), join(legacyArchive, "blobs", legacyScope));
  const legacyRows = [];
  for (const line of original.trimEnd().split("\n")) {
    const [name, row] = JSON.parse(line);
    if (name === "research_controls" || name === "reference_aliases" || name === "reference_alias_identifiers" ||
        (name === "changes" && (row.request_id === packageKey || JSON.parse(row.result).kind === "research-policy"))) continue;
    if (name === "items") {
      delete row.trashed;
      delete row.duplicate_of;
    }
    if (name === "jobs") {
      if (row.id === extraction.id) continue;
      delete row.mode;
      delete row.index_sha;
      delete row.provider_retries;
    }
    if (name === "members") {
      if (row.id === institutional.id) continue;
      delete row.identity;
    }
    legacyRows.push(JSON.stringify([name, row]) + "\n");
  }
  const legacyRecords = legacyRows.join("");
  await writeFile(join(legacyArchive, "records.ndjson"), legacyRecords);
  const {research_controls: _controls, webhook_subscriptions: _webhooks, reference_aliases: _aliases,
    reference_alias_identifiers: _aliasIdentifiers, ...legacyCounts} = manifest.counts;
  await writeFile(join(legacyArchive, "manifest.json"), JSON.stringify({...manifest, scope: legacyScope, version: 5, cursor: "8",
    counts: {...legacyCounts, changes: 8, jobs: 1, members: 2}, sha256: createHash("sha256").update(legacyRecords).digest("hex")}));
  await restore(to, legacyScope, restoredFiles, legacyArchive);
  const legacy = await openLibrary(to, legacyScope);
  t.after(() => legacy.close());
  assert.equal((await legacy.members.authenticate(reader.token)).id, reader.id);
  assert.equal((await legacy.jobs.controls.read()).usage.attempts, 0);
  assert.equal(await legacy.jobs.claim({localOnly: true}), null);
  assert.equal((await legacy.jobs.claim()).id, submission.id);
});

test("deferred research keeps its deadline and retry budget across a cross-engine restore", {
  skip: !process.env.RESTORE_DATABASE_URL && "Set RESTORE_DATABASE_URL to a second dedicated database"
}, async t => {
  const from = process.env.DATABASE_URL, to = process.env.RESTORE_DATABASE_URL;
  const scope = randomUUID(), id = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "metis-research-retry-backup-"));
  const archive = join(root, "archive");
  t.after(() => rm(root, {recursive: true, force: true}));
  const source = await openLibrary(from, scope);
  t.after(() => source.close());
  const capabilities = {canDiscover: true};
  await source.jobs.submit(id, {mode: "discover", question: "Find references on stormwater systems"});
  const started = await source.jobs.claim(capabilities);
  const error = "Research provider returned HTTP 503";
  assert.equal(await source.jobs.retryProvider(started, 60_000, error), true);
  const queued = await source.jobs.job(id);
  assert.ok(queued.retryAt > Date.now());
  const retryKey = randomUUID();
  assert.deepEqual(await source.jobs.retry(id, undefined, undefined, retryKey), queued);
  await backup(from, scope, join(root, "files"), archive);
  await restore(to, scope, join(root, "restored"), archive);
  const target = await openLibrary(to, scope);
  const sql = database(to);
  t.after(() => Promise.all([target.close(), sql.destroy()]));
  assert.deepEqual(await target.jobs.job(id), queued);
  assert.equal(await target.jobs.claim(capabilities), null);

  const row = () => sql("metis_jobs").where({library: scope, id});
  await row().update({lease_until: 0});
  const resumed = await target.jobs.claim(capabilities);
  assert.equal(resumed.providerRetries, 1);
  assert.equal(await target.jobs.retryProvider(resumed, 60_000, error), true);
  await row().update({lease_until: 0});
  const last = await target.jobs.claim(capabilities);
  assert.equal(last.providerRetries, 2);
  assert.equal(await target.jobs.retryProvider(last, 60_000, error), true);
  const failed = await target.jobs.job(id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, error);
  assert.equal(failed.retryAt, undefined);
  const cursor = await target.changeCursor();
  assert.deepEqual(await target.jobs.retry(id, undefined, undefined, retryKey), failed);
  assert.equal(await target.changeCursor(), cursor);
  await target.jobs.retry(id);
  const reset = await target.jobs.claim(capabilities);
  assert.equal(reset.providerRetries, 0);
  await row().update({lease_until: 0});
  assert.equal(await target.jobs.retryProvider(reset, 60_000, error), false);
  const fresh = await target.jobs.claim(capabilities);
  assert.equal(fresh.providerRetries, 0);
  assert.equal(await target.jobs.retryProvider(fresh, 86_400_001, error), true);
  assert.equal((await target.jobs.job(id)).state, "failed");
});
