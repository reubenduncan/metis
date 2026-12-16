import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import * as Y from "yjs";
import {decodeTransfer, encodeTransfer} from "../citations/manifest.mjs";
import {backup, restore} from "./backup.mjs";
import {libraryContext} from "./context.mjs";
import {database} from "./database.mjs";
import {identifiers} from "./identifiers.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("duplicate review archives copies, preserves their assets and relinks portable citations", async t => {
  const [scope, token, first, second, last] = Array.from({length: 5}, randomUUID);
  const path = await mkdtemp(join(tmpdir(), "metis-duplicates-"));
  const blobs = join(path, "blobs");
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(token), blobs);
  const server = apiServer(id => id === scope ? context : null, {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await server.shutdown(); await library.close(); await rm(path, {recursive: true, force: true}); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const send = (url, {body, method = "GET", key = randomUUID(), credential = token} = {}) => fetch(base + url, {
    method, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: {authorization: "Bearer " + credential, "idempotency-key": key,
      "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"}
  });
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await send("/blobs/" + sha256, {method: "PUT", body: bytes})).status, 200);
  const DOI = "10.5100/duplicate-review", pageUrl = "https://example.org/book", ISBN = "9780306406157";
  const fields = {type: "book", DOI, URL: pageUrl, ISBN, author: [{family: "García"}], issued: {"date-parts": [[2011]]}};
  await library.put(first, randomUUID(), 0, {...fields, title: "Original record",
    attachments: [{sha256, name: "review.pdf", contentType: "application/pdf"}]});
  await library.put(second, randomUUID(), 0, {...fields, title: "Second record", DOI: "https://doi.org/" + DOI.toUpperCase()});
  await library.put(last, randomUUID(), 0, {...fields, title: "Retained record", ISBN: "0306406152", URL: pageUrl + "#front"});
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  doc.getText("body").insert(0, "Keep the duplicate's original note.");
  await library.mergeNote(first, Buffer.from(Y.encodeStateAsUpdate(doc)));
  const note = await library.note(first);
  const annotation = randomUUID();
  await library.annotations.write(first, annotation, randomUUID(), {
    attachment: sha256, page: 1, kind: "page-note", comment: "Evidence on the original copy", baseRevision: 0
  });
  const {styleVersion, localeVersion} = await (await send("/citations/styles")).json();
  const {marker} = await (await send("/citations/export", {method: "POST",
    body: {version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
      clusters: [{id: "quote", references: [{id: first, locator: "4", label: "page"}]}]}})).json();
  assert.ok(marker);

  for (const [kind, expected] of [["doi", DOI], ["url", pageUrl], ["isbn", ISBN]]) {
    const response = await send("/duplicates?kind=" + kind, {credential: reader.token});
    assert.equal(response.status, 200);
    const {groups, next} = await response.json();
    assert.equal(next, null);
    assert.deepEqual(groups.map(({identifier, count}) => ({identifier, count})), [{identifier: expected, count: 3}]);
    const members = await (await send("/duplicates/" + groups[0].key + "?kind=" + kind, {credential: reader.token})).json();
    assert.deepEqual(members.items.map(item => item.id), [first, second, last].sort());
    assert.ok(members.items.every(item => item.creator === "García" && item.date === "2011"));
  }
  assert.equal((await send("/duplicates?after=invalid")).status, 400);
  const archive = (id, target, options = {}) => send("/items/" + id + "/duplicate", {method: "PUT",
    body: {baseRevision: 1, target, targetRevision: 1}, ...options});
  assert.equal((await archive(first, second, {credential: reader.token})).status, 403);
  assert.equal((await archive(first, first)).status, 400);
  assert.equal((await archive(first, randomUUID())).status, 404);
  assert.equal((await archive(first, second, {body: {baseRevision: 1, target: second, targetRevision: 2}})).status, 409);
  const key = randomUUID();
  const receipt = await (await archive(first, second, {key})).json();
  assert.deepEqual(receipt, {id: first, revision: 2, trashed: true, duplicateOf: second, cursor: receipt.cursor});
  assert.deepEqual(await (await archive(first, second, {key})).json(), receipt);
  assert.equal((await archive(first, last)).status, 409);
  assert.equal((await archive(second, last)).status, 200);
  assert.deepEqual(await library.duplicates.list("doi"), {groups: [], next: null});
  assert.equal((await library.get(first)).duplicateOf, last);
  assert.equal((await library.get(first)).data.attachments[0].sha256, sha256);
  assert.deepEqual(await library.note(first), note);
  assert.equal((await library.annotations.list(first, {attachment: sha256})).annotations[0].id, annotation);
  const linked = await (await send("/citations/relink", {method: "POST", body: {markers: [marker]}})).json();
  assert.deepEqual(linked.sources, [{sourceId: first, status: "linked", itemId: last, matchedBy: "duplicate"}]);
  const transfer = decodeTransfer(linked.occurrences[0].marker);
  assert.deepEqual(transfer.clusters[0].references, [{id: last, locator: "4", label: "page"}]);
  assert.match(linked.bibliography[0], /Retained record/);
  assert.equal((await library.capture(randomUUID(), {type: "book", title: "Captured again", DOI})).id, last);

  await library.patch(last, randomUUID(), 1, {DOI: "10.5100/retained", URL: "https://example.org/retained"}, undefined, ["ISBN"]);
  const foreign = randomUUID();
  const document = decodeTransfer(marker);
  document.items[0].id = foreign;
  document.clusters[0].references[0].id = foreign;
  const foreignMarker = encodeTransfer(document);
  const resolve = query => send(`/items/${foreign}/link?` + new URLSearchParams(query), {credential: reader.token});
  const urlDigest = createHash("sha256").update(pageUrl).digest("hex");
  for (const hint of [{doi: DOI}, {isbn: ISBN}, {urlDigest, type: "book"}]) {
    assert.deepEqual(await (await resolve(hint)).json(), {id: last, matchedBy: "duplicate"});
  }
  assert.deepEqual(await (await resolve({doi: DOI, attachment: sha256})).json(),
    {id: first, matchedBy: "duplicate", attachmentAvailable: true});
  assert.equal((await resolve({urlDigest, type: "chapter"})).status, 404);
  assert.equal((await resolve({isbn: ISBN, doi: "10.5100/conflicting"})).status, 404);
  const relink = () => send("/citations/relink", {method: "POST", body: {markers: [foreignMarker]}, credential: reader.token});
  const relinked = await (await relink()).json();
  assert.deepEqual(relinked.sources, [{sourceId: foreign, status: "linked", itemId: last, matchedBy: "duplicate"}]);
  assert.deepEqual(decodeTransfer(relinked.occurrences[0].marker).clusters[0].references,
    [{id: last, locator: "4", label: "page"}]);

  const ordinaryTrash = randomUUID(), otherCopy = randomUUID(), otherRetained = randomUUID();
  await library.put(ordinaryTrash, randomUUID(), 0, {...fields, title: "An unrelated copy in Trash"});
  assert.deepEqual(await (await resolve({doi: DOI})).json(), {id: ordinaryTrash, matchedBy: "doi"});
  await library.setTrash(ordinaryTrash, randomUUID(), {baseRevision: 1, trashed: true});
  assert.deepEqual(await (await resolve({doi: DOI})).json(), {id: last, matchedBy: "duplicate"});
  await library.put(otherCopy, randomUUID(), 0, {...fields, title: "A separately archived copy"});
  await library.put(otherRetained, randomUUID(), 0, {type: "book", title: "Another retained reference"});
  await library.markDuplicate(otherCopy, randomUUID(), {baseRevision: 1, target: otherRetained, targetRevision: 1});
  assert.equal((await resolve({doi: DOI})).status, 409);
  assert.deepEqual((await (await relink()).json()).sources, [{sourceId: foreign, status: "ambiguous"}]);
  await library.setTrash(otherRetained, randomUUID(), {baseRevision: 1, trashed: true});
  assert.deepEqual(await (await resolve({doi: DOI})).json(), {id: last, matchedBy: "duplicate"});
  await library.patch(last, randomUUID(), 2, {ISBN: "9780804429573"});
  assert.equal((await resolve({isbn: ISBN})).status, 404);
  await library.patch(last, randomUUID(), 3, {type: "chapter"});
  assert.equal((await resolve({urlDigest, type: "book"})).status, 404);

  if (process.env.RESTORE_DATABASE_URL) {
    const archivePath = join(path, "archive"), restoredBlobs = join(path, "restored");
    const manifest = await backup(process.env.DATABASE_URL, scope, blobs, archivePath);
    assert.equal(manifest.version, 15);
    const recordsFile = join(archivePath, "records.ndjson"), manifestFile = join(archivePath, "manifest.json");
    const originalRows = await readFile(recordsFile, "utf8");
    const cyclicRows = originalRows.trimEnd().split("\n").map(line => {
      const [kind, row] = JSON.parse(line);
      return kind === "items" && row.id === second ? JSON.stringify([kind, {...row, duplicate_of: first}]) : line;
    }).join("\n") + "\n";
    await writeFile(recordsFile, cyclicRows);
    await writeFile(manifestFile, JSON.stringify({...manifest, sha256: createHash("sha256").update(cyclicRows).digest("hex")}));
    await assert.rejects(restore(process.env.RESTORE_DATABASE_URL, scope, restoredBlobs, archivePath), /form a cycle/);
    await writeFile(recordsFile, originalRows);
    await writeFile(manifestFile, JSON.stringify(manifest));
    await restore(process.env.RESTORE_DATABASE_URL, scope, restoredBlobs, archivePath);
    const copy = await openLibrary(process.env.RESTORE_DATABASE_URL, scope);
    try {
      assert.equal((await copy.get(first)).duplicateOf, last);
      assert.equal((await copy.citationLinks(new Map([[first, transfer.items]]))).get(first).item.id, last);
      assert.deepEqual(await copy.resolveReferenceLink(foreign, null, null, {doi: DOI}), {id: last, matchedBy: "duplicate"});
      assert.deepEqual(await copy.note(first), note);
      assert.equal((await copy.annotations.list(first, {attachment: sha256})).annotations[0].id, annotation);
      assert.deepEqual(await readFile(join(restoredBlobs, scope, sha256)), bytes);
    } finally { await copy.close(); }
  }
  const restored = await library.setTrash(second, randomUUID(), {baseRevision: 2, trashed: false});
  assert.equal(restored.duplicateOf, null);
  assert.equal((await library.get(first)).duplicateOf, second);
  await library.setTrash(first, randomUUID(), {baseRevision: 2, trashed: false});
  assert.equal((await library.get(first)).duplicateOf, undefined);
  const original = await library.citationLinks(new Map([[first, transfer.items]]));
  assert.equal(original.get(first).item.id, first);
  assert.equal(original.get(first).matchedBy, "id");
});

test("duplicate review pages groups and members by a stable key", async t => {
  const library = await openLibrary(process.env.DATABASE_URL, randomUUID());
  t.after(() => library.close());
  const shared = "10.5100/large-group", ids = [];
  for (let i = 0; i < 26; i++) {
    const DOI = "10.5100/group-" + i;
    for (const title of ["First edition", "Imported edition"]) {
      await library.put(randomUUID(), randomUUID(), 0, {type: "book", title, DOI});
    }
    const id = randomUUID();
    ids.push(id);
    await library.put(id, randomUUID(), 0, {type: "book", title: "Shared " + i, DOI: shared});
  }
  const head = await library.duplicates.list("doi");
  assert.equal(head.groups.length, 25);
  const tail = await library.duplicates.list("doi", head.next);
  assert.equal(tail.groups.length, 2);
  assert.equal(tail.next, null);
  const groups = [...head.groups, ...tail.groups];
  assert.equal(new Set(groups.map(entry => entry.key)).size, 27);
  const group = groups.find(entry => entry.identifier === shared);
  assert.equal(group.count, ids.length);
  const members = await library.duplicates.members("doi", group.key);
  assert.equal(members.items.length, 25);
  const rest = await library.duplicates.members("doi", group.key, members.next);
  assert.equal(rest.next, null);
  assert.deepEqual([...members.items, ...rest.items].map(item => item.id), ids.sort());
});

test("duplicate review advances past indexed groups that contain archived copies", async t => {
  const scope = randomUUID(), connection = process.env.DATABASE_URL;
  const library = await openLibrary(connection, scope), db = database(connection);
  t.after(() => Promise.all([library.close(), db.destroy()]));
  const candidates = Array.from({length: 257}, (_, i) => {
    const DOI = "10.5100/archived-group-" + i;
    return {DOI, ...identifiers({DOI})[0]};
  }).sort((a, b) => a.digest < b.digest ? -1 : 1);
  const items = [], keys = [];
  for (const candidate of candidates) {
    for (const copy of [false, true]) {
      const id = randomUUID(), title = candidate.DOI, trashed = copy && candidate !== candidates.at(-1);
      const payload = JSON.stringify({id, title, type: "book", DOI: candidate.DOI});
      items.push({library: scope, id, title, trashed, revision: 1, payload});
      keys.push({library: scope, item: id, kind: candidate.kind, digest: candidate.digest});
    }
  }
  await db.transaction(async tx => {
    await tx("metis_items").insert(items);
    await tx("metis_item_identifiers").insert(keys);
  });
  const {groups, next} = await library.duplicates.list("doi");
  assert.equal(next, null);
  assert.deepEqual(groups.map(({key, count}) => ({key, count})), [{key: candidates.at(-1).digest, count: 2}]);
});

test("historical identifier lookup checks duplicate redirects beyond the first page", async t => {
  const scope = randomUUID(), url = process.env.DATABASE_URL;
  const library = await openLibrary(url, scope), db = database(url);
  t.after(() => Promise.all([library.close(), db.destroy()]));
  const first = randomUUID(), other = randomUUID();
  await library.put(first, randomUUID(), 0, {type: "book", title: "First retained reference"});
  await library.put(other, randomUUID(), 0, {type: "book", title: "Second retained reference"});
  const DOI = "10.5100/previous-edition";
  const [identifier] = identifiers({DOI});
  const ids = Array.from({length: 130}, randomUUID).sort();
  const items = ids.map(id => {
    const title = "Archived edition";
    return {library: scope, id, title, trashed: true, revision: 2, duplicate_of: id === ids.at(-1) ? other : first,
      payload: JSON.stringify({id, title, type: "book", DOI})};
  });
  await db.transaction(async tx => {
    await tx("metis_items").insert(items);
    await tx("metis_item_identifiers").insert(ids.map(item => ({library: scope, item, ...identifier})));
  });
  const source = randomUUID();
  const resolve = () => library.resolveReferenceLink(source, null, null, {doi: DOI});
  await assert.rejects(resolve, {status: 409});
  await library.setTrash(other, randomUUID(), {baseRevision: 1, trashed: true});
  assert.deepEqual(await resolve(), {id: first, matchedBy: "duplicate"});
});
