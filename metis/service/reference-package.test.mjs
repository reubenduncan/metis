import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buffer} from "node:stream/consumers";
import test from "node:test";
import yauzl from "yauzl";
import yazl from "yazl";
import {catalog} from "../citations/render.mjs";
import {decodeTransfer, encodeTransfer} from "../citations/manifest.mjs";
import {libraryChange} from "./changes.mjs";
import {libraryContext} from "./context.mjs";
import {database} from "./database.mjs";
import {libraryStore, openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import detachedZoteroLinks from "./migrations/039_zotero_detached_links.cjs";
import {addReferenceAliases, aliasTable} from "./reference-aliases.mjs";
import {apiServer} from "./server.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function entries(bytes) {
  const archive = await yauzl.fromBufferPromise(bytes);
  const entries = new Map();
  for await (const entry of archive.eachEntry()) entries.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
  return entries;
}

function zip(entries) {
  const archive = new yazl.ZipFile();
  for (const [name, contents] of entries) archive.addBuffer(contents, name);
  archive.end();
  return buffer(archive.outputStream);
}

test("portable packages carry verified files and keep citation links and metadata in populated libraries", {timeout: 30000}, async t => {
  const [sourceId, targetId, otherId, id, token] = Array.from({length: 5}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-package-"));
  const libraries = new Map();
  let server;
  t.after(async () => {
    await server?.shutdown();
    await Promise.all([...libraries.values()].map(({library}) => library.close()));
    await rm(root, {recursive: true, force: true});
  });
  const restoreUrl = process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL;
  async function open(scope, url) {
    const library = await openLibrary(url, scope);
    libraries.set(scope, libraryContext(library, scope, tokenDigest(token), root));
    return library;
  }
  const source = await open(sourceId, process.env.DATABASE_URL);
  const target = await open(targetId, restoreUrl);
  const other = await open(otherId, restoreUrl);
  server = apiServer(scope => libraries.get(scope), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const request = (scope, path, {method = "GET", body, key = randomUUID(), credential = token, media} = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${scope}${path}`, {method, body,
      headers: {authorization: "Bearer " + credential, "idempotency-key": key, ...(media && {"content-type": media})}});
  const paper = "/items/" + id;
  const writeMark = (scope, annotation, mark) => request(scope, paper + "/annotations/" + annotation,
    {method: "PUT", media: "application/json", body: JSON.stringify({baseRevision: 0, ...mark})});
  const deleteMark = (scope, annotation) => request(scope, paper + "/annotations/" + annotation,
    {method: "DELETE", media: "application/json", body: JSON.stringify({baseRevision: 1})});
  const readMarks = async (scope, attachment) => (await (await request(scope, paper + "/annotations?attachment=" + attachment)).json()).annotations;
  const doi = "10.5555/research-atlas";
  const original = {id, type: "book", title: "Research atlas", author: [{family: "Ali", given: "Sam"}], DOI: doi};
  const catalogue = {doi, sources: [{provider: "Crossref", url: "https://api.crossref.org/works/" + encodeURIComponent(doi)}]};
  await source.put(id, randomUUID(), 0, {...original, zotero: {origin: randomUUID(), library: 7, libraryType: "group",
    groupId: "78512", notes: [{text: "Internal note"}], key: "PRIVATE1"}});
  await source.saveDiscovery(randomUUID(), {data: {title: original.title, type: original.type, DOI: doi},
    evidence: catalogue, expiresAt: Date.now() + 60000});
  await target.put(id, randomUUID(), 0, {...original, title: "Team's edited atlas"});
  await other.put(randomUUID(), randomUUID(), 0, {type: "book", title: "Existing unrelated reference"});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const version = Buffer.concat([pdf, Buffer.from("\n% Second edition\n")]);
  for (const [scope, content] of [[sourceId, pdf], [sourceId, version], [targetId, pdf]]) {
    assert.equal((await request(scope, paper + "/pdf/" + sha(content), {method: "PUT", body: content, media: "application/pdf"})).status, 201);
  }
  const [highlightId, deletedId, jobId] = Array.from({length: 3}, randomUUID);
  const highlight = {attachment: sha(pdf), page: 2, kind: "highlight", quote: "Selected passage", comment: "Original observation",
    rects: [[10, 20, 60, 38]]};
  const pageNote = {attachment: sha(version), page: 1, kind: "page-note", comment: "Revision-specific observation"};
  const quote = "Down the Rabbit-Hole";
  const evidence = {itemId: id, sha256: pageNote.attachment, page: 1, method: "ocr", start: 0, end: quote.length, quote,
    ocrRects: [[20, 100, 140, 112]]};
  const selection = {findingIndex: 0, evidenceIndex: 0};
  const evidenceJob = {id: jobId, state: "succeeded", input: {sources: [evidence]},
    result: {model: "research-fixture", findings: [{claim: pageNote.comment, evidence: [evidence]}]}};
  const {id: noteId} = await source.annotations.saveResearchEvidence(evidenceJob, randomUUID(), selection,
    undefined, libraries.get(sourceId).blobs.describe);
  const researchEvidence = {jobId, findingIndex: 0, evidenceIndex: 0, method: evidence.method, start: evidence.start,
    end: evidence.end, quote, model: "research-fixture", ocrRects: evidence.ocrRects};
  assert.equal((await writeMark(sourceId, highlightId, highlight)).status, 200);
  assert.equal((await writeMark(sourceId, deletedId, pageNote)).status, 200);
  assert.equal((await deleteMark(sourceId, deletedId)).status, 200);
  assert.equal((await writeMark(targetId, highlightId, {...highlight, comment: "Team's edited observation"})).status, 200);
  const stored = await source.get(id);
  const [first, second] = stored.data.attachments;
  await source.patch(id, randomUUID(), stored.revision, {attachments: [
    {...first, key: "PRIVATE2", annotations: [{id: highlightId, key: "PRIVATE3"}]},
    {...second, name: "C:\\Users\\Private\\edited.pdf"}
  ]});
  const zoteroPdf = "/zotero-links?" + new URLSearchParams({url: "zotero://open-pdf/groups/78512/items/PRIVATE2?page=2"});
  const zoteroMark = zoteroPdf + encodeURIComponent("&annotation=PRIVATE3");
  const zoteroItem = "/zotero-links?" + new URLSearchParams({url: "zotero://select/groups/78512/items/PRIVATE1"});
  const reader = await source.members.issue({name: "Export reader", role: "reader"});
  const restricted = await target.members.issue({name: "Import reader", role: "reader"});
  const response = await request(sourceId, paper + "/package", {credential: reader.token});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.equal(response.headers.get("x-metis-reference-package-version"), "1");
  const exported = Buffer.from(await response.arrayBuffer());
  const files = await entries(exported);
  assert.deepEqual([...files.keys()], ["reference.json", "files/" + sha(pdf), "files/" + sha(version)]);
  const manifest = JSON.parse(files.get("reference.json"));
  assert.deepEqual(manifest.reference, original);
  assert.deepEqual(manifest.catalogueEvidence, catalogue);
  assert.equal(manifest.annotations, undefined);
  assert.equal(manifest.zoteroLinks.length, 3);
  assert.doesNotMatch(files.get("reference.json").toString(), /PRIVATE[123]|78512|Internal note/);
  assert.equal(manifest.files[1].name, "edited.pdf");
  assert.deepEqual(files.get("files/" + sha(pdf)), pdf);
  const send = (scope, body, options) => request(scope, "/reference-packages", {method: "POST", body, media: "application/zip", ...options});
  assert.equal((await send(targetId, exported, {credential: restricted.token})).status, 403);
  const corrupted = new Map(files).set("files/" + sha(version), Buffer.alloc(version.length));
  assert.equal((await send(otherId, await zip(corrupted))).status, 422);
  assert.equal((await request(otherId, "/blobs/" + sha(pdf))).status, 404);
  assert.equal((await request(otherId, paper)).status, 404);
  assert.equal((await request(sourceId, paper + "/package?annotations=unknown")).status, 400);
  const annotatedPackage = await request(sourceId, paper + "/package?annotations=true", {credential: reader.token});
  assert.equal(annotatedPackage.status, 200);
  assert.equal(annotatedPackage.headers.get("x-metis-reference-package-version"), "2");
  const annotatedZip = Buffer.from(await annotatedPackage.arrayBuffer());
  const annotatedFiles = await entries(annotatedZip);
  const annotatedManifest = JSON.parse(annotatedFiles.get("reference.json"));
  assert.equal(annotatedManifest.version, 2);
  assert.equal(annotatedManifest.zoteroLinks.length, 4);
  assert.deepEqual(annotatedManifest.annotations, [{id: highlightId, ...highlight}, {id: noteId, ...pageNote, researchEvidence}]);
  const withMetadata = (changes, archive = annotatedFiles) => {
    const manifest = {...annotatedManifest, ...changes};
    if (changes.annotations) manifest.zoteroLinks = annotatedManifest.zoteroLinks.filter(link => !link.annotation);
    return zip(new Map(archive).set("reference.json", Buffer.from(JSON.stringify(manifest))));
  };
  for (const bad of [[{id: highlightId, ...highlight, attachment: "0".repeat(64)}],
    [{id: highlightId, ...highlight, rects: [[20, 40, 15, 45]]}],
    [{id: noteId, ...pageNote, researchEvidence: {...researchEvidence, ocrRects: [[140, 100, 20, 112]]}}],
    [{id: highlightId, ...highlight}, {id: highlightId, ...pageNote}]]) {
    assert.equal((await send(otherId, await withMetadata({annotations: bad}))).status, 422);
  }
  const nonPdf = Buffer.from("This attachment is not a PDF");
  const nonPdfId = sha(nonPdf);
  const falsePdf = new Map(annotatedFiles);
  falsePdf.delete("files/" + sha(version));
  falsePdf.set("files/" + nonPdfId, nonPdf);
  assert.equal((await send(otherId, await withMetadata({
    files: [annotatedManifest.files[0], {...annotatedManifest.files[1], sha256: nonPdfId, size: nonPdf.length}],
    annotations: [{id: noteId, ...pageNote, attachment: nonPdfId}]
  }, falsePdf))).status, 422);
  assert.equal((await request(otherId, paper)).status, 404);
  assert.equal((await request(otherId, "/blobs/" + sha(pdf))).status, 404);

  const marksKey = randomUUID();
  const beforeConflict = await target.changeCursor();
  const saved = await target.get(id);
  for (const anchor of [{attachment: sha(version)}, {page: 1}]) {
    const conflicting = await send(targetId, await withMetadata({annotations: [{id: highlightId, ...highlight, ...anchor}]}), {key: marksKey});
    assert.equal(conflicting.status, 409);
    assert.deepEqual((await conflicting.json()).details, {id: highlightId, attachment: sha(pdf), page: 2});
    assert.equal(await target.changeCursor(), beforeConflict);
    assert.deepEqual(await target.get(id), saved);
    assert.equal((await request(targetId, "/blobs/" + sha(version))).status, 404);
    assert.equal((await readMarks(targetId, sha(pdf)))[0].comment, "Team's edited observation");
  }
  // The write still rejects an annotation collision if it occurs after preflight.
  await assert.rejects(target.importReferencePackage(marksKey, sha(annotatedZip), original, annotatedManifest.files, undefined,
    {annotations: [{id: highlightId, ...highlight, page: 1}]}), {status: 409});
  assert.equal(await target.changeCursor(), beforeConflict);
  assert.deepEqual(await target.get(id), saved);

  const key = randomUUID();
  const merged = await send(targetId, exported, {key});
  assert.equal(merged.status, 200);
  const receipt = await merged.json();
  assert.deepEqual({id: receipt.id, status: receipt.status, addedFiles: receipt.addedFiles}, {id, status: "present", addedFiles: 1});
  assert.deepEqual(await (await send(targetId, exported, {key})).json(), receipt);
  assert.equal((await send(targetId, await zip(corrupted), {key})).status, 409);
  assert.equal((await (await send(targetId, exported)).json()).addedFiles, 0);
  assert.equal((await target.get(id)).data.title, "Team's edited atlas");
  assert.deepEqual(await (await request(targetId, zoteroItem, {credential: restricted.token})).json(), {library: targetId, reference: id});
  assert.deepEqual(await (await request(targetId, zoteroPdf)).json(), {library: targetId, reference: id, attachment: sha(pdf), page: 2});
  assert.equal((await request(targetId, zoteroMark)).status, 404);
  assert.equal((await request(targetId, zoteroItem.replace("78512", "78513"))).status, 404);
  assert.deepEqual((await target.get(id)).data.catalogueEvidence, catalogue);
  assert.deepEqual(Buffer.from(await (await request(targetId, "/blobs/" + sha(version))).arrayBuffer()), version);
  const before = await target.get(id);
  const existing = before.data.attachments.map(file => file.sha256 === sha(pdf) ?
    {...file, contentType: "application/octet-stream", name: "Team's original file"} : file);
  await target.patch(id, randomUUID(), before.revision, {attachments: existing});
  const cursor = await target.changeCursor();
  const annotatedMerge = await send(targetId, annotatedZip, {key: marksKey});
  assert.equal(annotatedMerge.status, 200);
  const marksReceipt = await annotatedMerge.json();
  assert.deepEqual([marksReceipt.addedFiles, marksReceipt.addedAnnotations, marksReceipt.existingAnnotations], [0, 1, 1]);
  assert.deepEqual(await target.changes(cursor), [marksReceipt]);
  assert.deepEqual(await (await send(targetId, annotatedZip, {key: marksKey})).json(), marksReceipt);
  assert.equal((await readMarks(targetId, sha(pdf)))[0].comment, "Team's edited observation");
  assert.deepEqual(await (await request(targetId, zoteroMark)).json(),
    {library: targetId, reference: id, attachment: sha(pdf), page: 2, annotation: highlightId});
  const mergedReference = await target.get(id);
  const {zoteroLinks: ignored, ...replacementMetadata} = mergedReference.data;
  await target.put(id, randomUUID(), mergedReference.revision, replacementMetadata);
  assert.deepEqual(await (await request(targetId, zoteroMark)).json(),
    {library: targetId, reference: id, attachment: sha(pdf), page: 2, annotation: highlightId});
  const [transferredNote] = await readMarks(targetId, sha(version));
  assert.equal(transferredNote.id, noteId);
  assert.deepEqual(transferredNote.researchEvidence, researchEvidence);
  const preservedFile = (await target.get(id)).data.attachments.find(file => file.sha256 === sha(pdf));
  assert.equal(preservedFile.name, "Team's original file");
  assert.equal(preservedFile.contentType, "application/pdf");
  const added = await send(otherId, annotatedZip);
  assert.equal(added.status, 201);
  assert.equal((await added.json()).addedAnnotations, 2);
  assert.equal((await other.get(id)).data.attachments.length, 2);
  assert.equal((await other.get(id)).data.zotero, undefined);
  assert.deepEqual((await other.get(id)).data.catalogueEvidence, catalogue);
  assert.equal((await deleteMark(otherId, noteId)).status, 200);
  const repeated = await (await send(otherId, annotatedZip)).json();
  assert.deepEqual([repeated.addedAnnotations, repeated.existingAnnotations], [0, 2]);
  assert.deepEqual(await readMarks(otherId, sha(version)), []);

  const {styleVersion, localeVersion} = catalog();
  const marker = encodeTransfer({version: 1, style: "apa", styleVersion, locale: "en-US", localeVersion,
    items: [original], clusters: [{id: "portable", references: [{id, locator: "12"}]}]});
  const relink = await request(targetId, "/citations/relink", {method: "POST", media: "application/json", body: JSON.stringify({markers: [marker]})});
  const result = await relink.json();
  assert.equal(relink.status, 200);
  assert.equal(result.sources[0].matchedBy, "id");
  assert.equal(result.sources[0].itemId, id);
  const updatedMarker = decodeTransfer(result.occurrences[0].marker);
  assert.equal(updatedMarker.items[0].title, "Team's edited atlas");
  assert.equal(updatedMarker.clusters[0].references[0].locator, "12");

  const link = (scope, item, attachment, credential = token) => request(scope,
    "/items/" + item + "/link" + (attachment ? "?" + new URLSearchParams({attachment}) : ""), {credential});
  assert.deepEqual(await (await link(targetId, id, sha(version), restricted.token)).json(),
    {id, matchedBy: "id", attachmentAvailable: true});
  assert.equal((await link(targetId, id, sha(version), reader.token)).status, 401);
  assert.equal((await link(targetId, id, "invalid")).status, 400);
  assert.equal((await link(targetId, randomUUID())).status, 404);
  assert.deepEqual(await (await link(targetId, randomUUID(), sha(version))).json(),
    {id, matchedBy: "attachment", attachmentAvailable: true});
  const alias = randomUUID();
  const sameFile = (await other.get(id)).data.attachments.find(file => file.sha256 === sha(pdf));
  await other.put(alias, randomUUID(), 0, {type: "book", title: "Another record for the PDF", attachments: [sameFile]});
  assert.equal((await link(otherId, randomUUID(), sha(pdf))).status, 409);
  const annotationLink = (scope, reference, query, credential = token) => request(scope,
    `/items/${reference}/link?` + new URLSearchParams(query), {credential});
  const foreign = randomUUID();
  assert.deepEqual(await (await annotationLink(otherId, foreign, {attachment: sha(pdf), doi})).json(),
    {id, matchedBy: "doi", attachmentAvailable: true});
  assert.deepEqual(await (await annotationLink(otherId, foreign, {attachment: "0".repeat(64), doi})).json(),
    {id, matchedBy: "doi", attachmentAvailable: false});
  assert.equal((await annotationLink(otherId, foreign, {doi}, reader.token)).status, 401);
  const annotation = {attachment: sha(pdf), annotation: highlightId};
  assert.deepEqual(await (await annotationLink(otherId, alias, annotation)).json(), {
    id, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: highlightId, page: 2}
  });
  assert.equal((await annotationLink(otherId, alias, annotation, reader.token)).status, 401);
  assert.equal((await annotationLink(otherId, alias, {annotation: highlightId})).status, 400);
  assert.equal((await annotationLink(otherId, alias, {...annotation, attachment: sha(version)})).status, 404);
  assert.equal((await annotationLink(otherId, id, {attachment: sha(version), annotation: noteId})).status, 404);
  const wrongPage = await request(otherId, paper + "/annotations?" + new URLSearchParams({attachment: sha(pdf), page: 1, focus: highlightId}));
  assert.equal((await wrongPage.json()).focusedAnnotation, null);
  await other.markDuplicate(alias, randomUUID(), {baseRevision: 1, target: id, targetRevision: (await other.get(id)).revision});
  assert.deepEqual(await (await link(otherId, alias)).json(), {id, matchedBy: "duplicate"});
  assert.deepEqual(await (await link(otherId, alias, sha(pdf))).json(), {id: alias, matchedBy: "id", attachmentAvailable: true});
  assert.deepEqual(await (await link(otherId, alias, sha(version))).json(), {id, matchedBy: "duplicate", attachmentAvailable: true});
  assert.deepEqual(await (await link(otherId, alias, "0".repeat(64))).json(), {id, matchedBy: "duplicate", attachmentAvailable: false});

  const recipient = await other.get(id);
  await other.patch(id, randomUUID(), recipient.revision, {attachments: recipient.data.attachments.filter(file => file.sha256 !== sha(pdf))});
  const annotationTarget = {library: otherId, reference: id, ...annotation, page: 2};
  assert.deepEqual(await (await request(otherId, zoteroMark)).json(), annotationTarget);
  const receivingDb = database(restoreUrl);
  try {
    // A gateway before the backfill removed the index entries on detachment.
    await receivingDb("metis_zotero_links").where({library: otherId, item: id, attachment: sha(pdf)}).delete();
    assert.equal((await request(otherId, zoteroMark)).status, 404);
    await detachedZoteroLinks.up(receivingDb);
    await detachedZoteroLinks.up(receivingDb);
    assert.deepEqual(await (await request(otherId, zoteroMark)).json(), annotationTarget);
    assert.deepEqual(await (await annotationLink(otherId, id, annotation)).json(), {id, matchedBy: "annotation",
      attachmentAvailable: true, annotation: {id: highlightId, page: 2}, attachmentItem: alias});
  } finally { await receivingDb.destroy(); }

  const [mergedScope, retainedId] = Array.from({length: 2}, randomUUID);
  async function prepareMerge(scope) {
    const library = await open(scope, restoreUrl);
    await library.put(id, randomUUID(), 0, original);
    await library.put(retainedId, randomUUID(), 0, {...original, id: retainedId, title: "Retained atlas"});
    assert.equal((await request(scope, paper + "/pdf/" + sha(version),
      {method: "PUT", body: version, media: "application/pdf"})).status, 201);
    const {itemId, sha256} = evidence;
    await library.jobs.submit(jobId, {mode: "summarise", sources: [{itemId, sha256}]}, undefined,
      {provider: {url: new URL("http://127.0.0.1:1/chat"), model: "research-fixture"}});
    const claim = await library.jobs.claim();
    assert.equal(claim.id, jobId);
    await library.jobs.finish(claim, evidenceJob.result);
    return library;
  }
  const mergedLibrary = await prepareMerge(mergedScope);
  const archivedJob = {...evidenceJob, id: randomUUID()};
  const archivedMark = await mergedLibrary.annotations.saveResearchEvidence(archivedJob, randomUUID(), selection,
    undefined, libraries.get(mergedScope).blobs.describe);
  await mergedLibrary.markDuplicate(id, randomUUID(), {baseRevision: 2, target: retainedId, targetRevision: 1});
  assert.equal((await (await send(mergedScope, annotatedZip)).json()).id, retainedId);
  assert.deepEqual(await (await annotationLink(mergedScope, id, annotation)).json(), {
    id: retainedId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: highlightId, page: 2}
  });
  const noteLink = await annotationLink(mergedScope, id, {attachment: evidence.sha256, annotation: noteId});
  assert.deepEqual(await noteLink.json(), {id: retainedId, matchedBy: "annotation", attachmentAvailable: true,
    annotation: {id: noteId, page: evidence.page}});
  const focusedPath = `/items/${retainedId}/annotations?` + new URLSearchParams({attachment: evidence.sha256, page: evidence.page, focus: noteId});
  const importedNote = await request(mergedScope, focusedPath);
  assert.equal(importedNote.status, 200);
  assert.deepEqual((await importedNote.json()).focusedAnnotation.researchEvidence, {...researchEvidence, sourceItem: id});
  const jobPath = "/jobs/" + jobId;
  const reopenedJob = await request(mergedScope, jobPath);
  assert.equal(reopenedJob.status, 200);
  const savedEvidence = [{...selection, id: noteId, item: retainedId,
    attachment: evidence.sha256, page: evidence.page, revision: 1}];
  assert.deepEqual((await reopenedJob.json()).savedEvidence, savedEvidence);
  const savedAgain = await request(mergedScope, jobPath + "/annotations",
    {method: "POST", media: "application/json", body: JSON.stringify(selection)});
  assert.equal(savedAgain.status, 200);
  const {id: savedId, item: noteOwner, created} = await savedAgain.json();
  assert.deepEqual({savedId, noteOwner, created}, {savedId: noteId, noteOwner: retainedId, created: false});
  const retainedPackage = await request(mergedScope, `/items/${retainedId}/package?annotations=true&archivedPdfs=true`);
  assert.equal(retainedPackage.status, 200);
  const retainedZip = await entries(Buffer.from(await retainedPackage.arrayBuffer()));
  const retainedManifest = JSON.parse(retainedZip.get("reference.json"));
  const packedMarks = retainedManifest.annotations;
  assert.deepEqual(packedMarks.find(mark => mark.id === noteId).researchEvidence, {...researchEvidence, sourceItem: id});
  assert.deepEqual(packedMarks.find(mark => mark.id === archivedMark.id).researchEvidence,
    {...researchEvidence, jobId: archivedJob.id, sourceItem: id});

  // Older packages could already name the retained item while leaving the research source implicit.
  const legacyScope = randomUUID();
  const legacy = await prepareMerge(legacyScope);
  await legacy.markDuplicate(id, randomUUID(), {baseRevision: 2, target: retainedId, targetRevision: 1});
  const legacyManifest = {...retainedManifest, annotations: packedMarks.map(mark => mark.id === noteId
    ? {...mark, researchEvidence} : mark)};
  const legacyZip = await zip(new Map(retainedZip).set("reference.json", Buffer.from(JSON.stringify(legacyManifest))));
  assert.equal((await send(legacyScope, legacyZip)).status, 200);
  const legacyNote = await request(legacyScope, focusedPath);
  assert.equal(legacyNote.status, 200);
  assert.deepEqual((await legacyNote.json()).focusedAnnotation.researchEvidence, researchEvidence);
  const legacyJob = await request(legacyScope, jobPath);
  assert.equal(legacyJob.status, 200);
  assert.deepEqual((await legacyJob.json()).savedEvidence, savedEvidence);
  const legacyReplay = await request(legacyScope, jobPath + "/annotations",
    {method: "POST", media: "application/json", body: JSON.stringify(selection)});
  assert.equal(legacyReplay.status, 200);
  assert.equal((await legacyReplay.json()).created, false);
  const reexport = await request(legacyScope, `/items/${retainedId}/package?annotations=true`);
  assert.equal(reexport.status, 200);
  const reexported = await entries(Buffer.from(await reexport.arrayBuffer()));
  const reexportedMarks = JSON.parse(reexported.get("reference.json")).annotations;
  assert.deepEqual(reexportedMarks.find(mark => mark.id === noteId).researchEvidence, {...researchEvidence, sourceItem: id});
  assert.deepEqual(reexportedMarks.find(mark => mark.id === archivedMark.id).researchEvidence,
    {...researchEvidence, jobId: archivedJob.id, sourceItem: id});
  const retained = await mergedLibrary.get(retainedId);
  await mergedLibrary.patch(retainedId, randomUUID(), retained.revision, {attachments: []});
  assert.equal((await annotationLink(mergedScope, id, annotation)).status, 409);

  const publishedId = randomUUID(), previousId = randomUUID(), localId = randomUUID();
  const published = {type: "book", title: "Original expedition guide", DOI: "10.5555/expedition-guide"};
  const earlierDoi = "10.5555/earlier-expedition-guide";
  const earlierUrl = "https://publisher.example/guide?private-token=old";
  const earlierIsbn = "9780306406157";
  const publishedPath = "/items/" + publishedId;
  await source.put(publishedId, randomUUID(), 0, published);
  await source.put(previousId, randomUUID(), 0, {...published, DOI: earlierDoi, URL: earlierUrl,
    ISBN: earlierIsbn, title: "Earlier expedition record"});
  await source.markDuplicate(previousId, randomUUID(), {baseRevision: 1, target: publishedId, targetRevision: 1});
  assert.equal((await request(sourceId, publishedPath + "/pdf/" + sha(pdf), {method: "PUT", body: pdf, media: "application/pdf"})).status, 201);
  const newMark = randomUUID();
  assert.equal((await request(sourceId, publishedPath + "/annotations/" + newMark, {method: "PUT", media: "application/json",
    body: JSON.stringify({baseRevision: 0, attachment: sha(pdf), page: 2, kind: "page-note", comment: "Published field note"})})).status, 200);
  const originalZip = Buffer.from(await (await request(sourceId, publishedPath + "/package?annotations=true")).arrayBuffer());
  await target.put(localId, randomUUID(), 0, {...published, title: "Locally checked guide", publisher: "Receiving society"});
  const reimportKey = randomUUID();
  const concurrent = await Promise.all([send(targetId, originalZip, {key: reimportKey}), send(targetId, originalZip, {key: reimportKey})]);
  assert.ok(concurrent.every(response => response.status === 200));
  const [firstImport, replay] = await Promise.all(concurrent.map(response => response.json()));
  assert.deepEqual(replay, firstImport);
  assert.deepEqual({id: firstImport.id, matchedBy: firstImport.matchedBy, files: firstImport.addedFiles, notes: firstImport.addedAnnotations},
    {id: localId, matchedBy: "doi", files: 1, notes: 1});
  assert.deepEqual((await target.list(null, "expedition guide")).items, []);
  assert.deepEqual((await target.list(null, "Locally checked guide")).items.map(({id}) => id), [localId]);
  await target.patch(localId, randomUUID(), firstImport.revision, {DOI: "10.5555/verified-edition"});
  assert.equal((await target.get(localId)).data.publisher, "Receiving society");
  for (const alias of [publishedId, previousId]) assert.deepEqual(await (await link(targetId, alias)).json(), {id: localId, matchedBy: "alias"});
  const unknownId = randomUUID();
  for (const hint of [{doi: earlierDoi}, {isbn: earlierIsbn}, {urlDigest: sha(earlierUrl), type: "book"}, {doi: published.DOI}]) {
    const lookedUp = await annotationLink(targetId, unknownId, hint);
    assert.equal(lookedUp.status, 200);
    assert.deepEqual(await lookedUp.json(), {id: localId, matchedBy: "alias"});
  }
  assert.equal((await annotationLink(targetId, unknownId, {urlDigest: sha(earlierUrl), type: "chapter"})).status, 404);
  assert.deepEqual(await (await annotationLink(targetId, publishedId, {attachment: sha(pdf), annotation: newMark})).json(),
    {id: localId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});
  assert.equal((await target.citationLinks(new Map([[publishedId, [{...published, id: publishedId}]]]))).get(publishedId).matchedBy, "alias");
  assert.deepEqual((await target.importBibliography([{...published, id: publishedId}], randomUUID())).items,
    [{id: localId, status: "present"}]);
  await assert.rejects(target.put(publishedId, randomUUID(), 0, published), {status: 409});
  assert.equal((await (await send(targetId, originalZip)).json()).matchedBy, "alias");

  const forwardedZip = Buffer.from(await (await request(targetId, `/items/${localId}/package?annotations=true`)).arrayBuffer());
  const forwardedFiles = await entries(forwardedZip);
  const forwarded = JSON.parse(forwardedFiles.get("reference.json"));
  assert.deepEqual(forwarded.referenceAliases, [publishedId, previousId].sort());
  assert.equal(JSON.stringify(forwarded).includes(earlierUrl), false);
  assert.ok(forwarded.referenceAliasIdentifiers.some(entry => entry.id === previousId && entry.kind === "url" && entry.value === sha(earlierUrl)));
  assert.equal((await send(otherId, forwardedZip)).status, 201);
  assert.deepEqual(await (await link(otherId, publishedId)).json(), {id: localId, matchedBy: "alias"});
  assert.deepEqual(await (await link(otherId, previousId, sha(pdf))).json(), {id: localId, matchedBy: "alias", attachmentAvailable: true});
  assert.deepEqual(await (await annotationLink(otherId, publishedId, {attachment: sha(pdf), annotation: newMark})).json(),
    {id: localId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});
  assert.deepEqual(await (await annotationLink(otherId, unknownId, {doi: earlierDoi, attachment: sha(pdf)})).json(),
    {id: localId, matchedBy: "alias", attachmentAvailable: true});
  const historicMarker = encodeTransfer({version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
    items: [{id: unknownId, type: "book", title: "Legacy citation", DOI: earlierDoi}],
    clusters: [{id: "older-expedition", references: [{id: unknownId, locator: "11"}]}]});
  const relinked = await request(otherId, "/citations/relink", {method: "POST", media: "application/json",
    body: JSON.stringify({markers: [historicMarker]})});
  assert.equal(relinked.status, 200);
  assert.deepEqual((await relinked.json()).sources, [{sourceId: unknownId, status: "linked", itemId: localId, matchedBy: "alias"}]);
  const malformed = new Map(forwardedFiles).set("reference.json", Buffer.from(JSON.stringify({...forwarded,
    referenceAliasIdentifiers: [{id: unknownId, kind: "doi", value: sha(earlierDoi)}]})));
  assert.equal((await send(otherId, await zip(malformed))).status, 422);
  const differentDoi = "10.5555/different-history";
  const revisedAlias = new Map(forwardedFiles).set("reference.json", Buffer.from(JSON.stringify({...forwarded,
    referenceAliasIdentifiers: forwarded.referenceAliasIdentifiers.map(entry => entry.id === previousId && entry.kind === "doi"
      ? {...entry, value: sha(differentDoi)} : entry)})));
  assert.equal((await send(otherId, await zip(revisedAlias))).status, 200);
  assert.equal((await annotationLink(otherId, unknownId, {doi: differentDoi})).status, 404);
  assert.deepEqual(await (await annotationLink(otherId, unknownId, {doi: earlierDoi})).json(), {id: localId, matchedBy: "alias"});
  const newCapture = await other.capture(randomUUID(), {type: "book", title: "Independent browser capture", DOI: earlierDoi});
  assert.equal(newCapture.created, true);
  assert.deepEqual(await (await annotationLink(otherId, unknownId, {doi: earlierDoi})).json(), {id: newCapture.id, matchedBy: "doi"});
  const rivalId = randomUUID(), rivalOldId = randomUUID();
  await source.put(rivalId, randomUUID(), 0, {type: "book", title: "Independently reviewed guide"});
  await source.put(rivalOldId, randomUUID(), 0, {type: "book", title: "Earlier citation in another collection", DOI: earlierDoi});
  await source.markDuplicate(rivalOldId, randomUUID(), {baseRevision: 1, target: rivalId, targetRevision: 1});
  const rival = await request(sourceId, `/items/${rivalId}/package`);
  assert.equal(rival.status, 200);
  assert.equal((await send(otherId, Buffer.from(await rival.arrayBuffer()))).status, 201);
  await other.setTrash(newCapture.id, randomUUID(), {baseRevision: newCapture.revision, trashed: true});
  assert.equal((await annotationLink(otherId, unknownId, {doi: earlierDoi})).status, 409);
  assert.deepEqual(await (await link(otherId, previousId)).json(), {id: localId, matchedBy: "alias"});
  const bad = new Map(forwardedFiles).set("reference.json", Buffer.from(JSON.stringify({...forwarded, referenceAliases: [publishedId, id],
    referenceAliasIdentifiers: forwarded.referenceAliasIdentifiers.filter(entry => entry.id === publishedId)})));
  assert.equal((await send(otherId, await zip(bad))).status, 409);
  assert.deepEqual(await (await link(otherId, id)).json(), {id, matchedBy: "id"});
  const badIds = new Map(forwardedFiles).set("reference.json", Buffer.from(JSON.stringify({...forwarded, referenceAliases: [localId]})));
  assert.equal((await send(otherId, await zip(badIds))).status, 422);

  const copies = [randomUUID(), randomUUID()];
  for (const copy of copies) await mergedLibrary.put(copy, randomUUID(), 0, published);
  assert.equal((await send(mergedScope, originalZip)).status, 409);
  for (const copy of copies) await mergedLibrary.setTrash(copy, randomUUID(), {baseRevision: 1, trashed: true});
  assert.match((await (await send(mergedScope, originalZip)).json()).error, /Restore the matching reference from Trash/);

  const replacement = randomUUID();
  const textBytes = Buffer.from("Project attachment from the duplicate");
  assert.equal((await request(targetId, "/blobs/" + sha(textBytes), {method: "PUT", body: textBytes,
    media: "application/octet-stream"})).status, 200);
  const archivedRecord = await target.get(localId);
  await target.patch(localId, randomUUID(), archivedRecord.revision, {attachments: [...archivedRecord.data.attachments,
    {sha256: sha(textBytes), name: "project.txt", contentType: "text/plain"}]});
  await target.put(replacement, randomUUID(), 0, {...published, title: "Retained expedition guide"});
  await target.markDuplicate(localId, randomUUID(), {baseRevision: (await target.get(localId)).revision, target: replacement, targetRevision: 1});
  assert.deepEqual(await (await link(targetId, publishedId)).json(), {id: replacement, matchedBy: "alias"});
  assert.deepEqual(await (await link(targetId, publishedId, sha(pdf))).json(), {id: localId, matchedBy: "alias", attachmentAvailable: true});
  const archivedAndAliased = await target.importBibliography([{...published, id: publishedId}, {...published, id: localId}], randomUUID());
  assert.deepEqual(archivedAndAliased.items, [{id: replacement, status: "present"}, {id: localId, status: "trashed"}]);

  // The retained record can acquire its own PDF version before a later duplicate review.
  assert.equal((await request(targetId, `/items/${replacement}/pdf/${sha(version)}`, {method: "PUT", body: version,
    media: "application/pdf"})).status, 201);
  const currentId = randomUUID();
  await target.put(currentId, randomUUID(), 0, {...published, title: "Current expedition guide"});
  await target.markDuplicate(replacement, randomUUID(), {baseRevision: (await target.get(replacement)).revision,
    target: currentId, targetRevision: 1});
  // The active atlas has the same PDF bytes but is outside the guide's redirect chain.
  assert.deepEqual(await (await link(targetId, publishedId, sha(version))).json(),
    {id: replacement, matchedBy: "alias", attachmentAvailable: true});
  assert.deepEqual(await (await link(targetId, localId, sha(version))).json(),
    {id: replacement, matchedBy: "duplicate", attachmentAvailable: true});
  assert.deepEqual(await (await link(targetId, publishedId)).json(), {id: currentId, matchedBy: "alias"});
  assert.deepEqual(await (await annotationLink(targetId, publishedId, {attachment: sha(pdf), annotation: newMark})).json(),
    {id: localId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});
  assert.equal((await request(targetId, `/items/${currentId}/pdf/${sha(version)}`, {method: "PUT", body: version,
    media: "application/pdf"})).status, 201);
  assert.deepEqual(await (await link(targetId, publishedId, sha(version))).json(),
    {id: currentId, matchedBy: "alias", attachmentAvailable: true});

  const currentPackage = `/items/${currentId}/package`;
  const standard = await request(targetId, currentPackage + "?annotations=true", {credential: restricted.token});
  const standardManifest = JSON.parse((await entries(Buffer.from(await standard.arrayBuffer()))).get("reference.json"));
  assert.deepEqual(standardManifest.files.map(file => file.sha256), [sha(version)]);
  assert.deepEqual(standardManifest.annotations, []);
  assert.equal((await request(targetId, currentPackage + "?archivedPdfs=invalid")).status, 400);
  assert.equal((await request(targetId, currentPackage + "?archivedPdfs=true&archivedPdfs=false")).status, 400);
  const full = await request(targetId, currentPackage + "?archivedPdfs=true&annotations=true", {credential: restricted.token});
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("x-metis-reference-package-archived-pdfs"), "true");
  const fullZip = Buffer.from(await full.arrayBuffer());
  const archive = await entries(fullZip);
  const complete = JSON.parse(archive.get("reference.json"));
  assert.deepEqual(complete.files.map(file => file.sha256).sort(), [sha(pdf), sha(version)].sort());
  assert.deepEqual(complete.referenceAliases, [replacement, localId, previousId, publishedId].sort());
  assert.deepEqual(archive.get("files/" + sha(pdf)), pdf);
  assert.deepEqual(archive.get("files/" + sha(version)), version);
  assert.deepEqual(complete.annotations.map(mark => mark.id), [newMark]);
  const withoutMarks = await request(targetId, currentPackage + "?archivedPdfs=true");
  const filesOnly = JSON.parse((await entries(Buffer.from(await withoutMarks.arrayBuffer()))).get("reference.json"));
  assert.equal(filesOnly.version, 1);
  assert.deepEqual(filesOnly.files, complete.files);
  assert.equal(filesOnly.annotations, undefined);

  const receivingScope = randomUUID();
  const receiving = await open(receivingScope, process.env.DATABASE_URL);
  const moved = await send(receivingScope, fullZip);
  assert.equal(moved.status, 201);
  assert.equal((await moved.json()).addedAnnotations, 1);
  assert.deepEqual(await (await link(receivingScope, publishedId, sha(pdf))).json(),
    {id: currentId, matchedBy: "alias", attachmentAvailable: true});
  assert.deepEqual(await (await annotationLink(receivingScope, previousId, {attachment: sha(pdf), annotation: newMark})).json(),
    {id: currentId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});
  assert.equal((await receiving.get(currentId)).data.title, "Current expedition guide");

  const carried = await receiving.get(currentId);
  const carriedPdf = carried.data.attachments.find(file => file.sha256 === sha(pdf));
  const detached = await receiving.patch(currentId, randomUUID(), carried.revision,
    {attachments: carried.data.attachments.filter(file => file.sha256 !== sha(pdf))});
  const savedLink = {attachment: sha(pdf), annotation: newMark};
  const sibling = "00000000-0000-4000-8000-000000000010", newest = randomUUID();
  const unrelatedCopy = "00000000-0000-4000-8000-000000000011";
  for (const id of ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"]) {
    await receiving.put(id, randomUUID(), 0, {type: "book", title: "File recorded as data",
      attachments: [{sha256: sha(pdf), name: "source.dat", contentType: "application/octet-stream"}]});
  }
  assert.equal((await annotationLink(receivingScope, previousId, savedLink)).status, 409);
  const detachedPackage = "/items/" + currentId + "/package?annotations=true";
  const genericExport = await request(receivingScope, detachedPackage);
  assert.equal(genericExport.status, 200);
  const genericFiles = await entries(Buffer.from(await genericExport.arrayBuffer()));
  assert.equal(genericFiles.has("files/" + sha(pdf)), false);
  assert.deepEqual(JSON.parse(genericFiles.get("reference.json")).annotations, []);
  await receiving.put(sibling, randomUUID(), 0, {...published, title: "Copy holding the exact PDF", attachments: [carriedPdf]});
  await receiving.put(newest, randomUUID(), 0, {...published, title: "Newest retained expedition guide"});
  assert.deepEqual(await (await link(receivingScope, previousId, sha(pdf))).json(),
    {id: sibling, matchedBy: "attachment", attachmentAvailable: true});
  const anchored = {id: currentId, matchedBy: "annotation", attachmentAvailable: true,
    attachmentItem: sibling, annotation: {id: newMark, page: 2}};
  assert.deepEqual(await (await annotationLink(receivingScope, previousId, savedLink)).json(), anchored);
  await receiving.put(unrelatedCopy, randomUUID(), 0, {type: "book", title: "Unrelated shared copy", attachments: [carriedPdf]});
  assert.equal((await link(receivingScope, previousId, sha(pdf))).status, 409);
  assert.deepEqual(await (await annotationLink(receivingScope, previousId, savedLink)).json(), anchored);
  const detachedExport = await request(receivingScope, detachedPackage);
  assert.equal(detachedExport.status, 200);
  const detachedZip = Buffer.from(await detachedExport.arrayBuffer());
  const detachedFiles = await entries(detachedZip);
  const detachedManifest = JSON.parse(detachedFiles.get("reference.json"));
  assert.equal(detachedManifest.reference.title, "Current expedition guide");
  assert.deepEqual(detachedManifest.files.map(file => file.sha256).sort(), [sha(pdf), sha(version)].sort());
  assert.deepEqual(detachedFiles.get("files/" + sha(pdf)), pdf);
  assert.deepEqual(detachedManifest.annotations.map(({id, attachment, page}) => ({id, attachment, page})),
    [{id: newMark, attachment: sha(pdf), page: 2}]);
  const detachedScope = randomUUID();
  await open(detachedScope, restoreUrl);
  const detachedImport = await send(detachedScope, detachedZip);
  assert.equal(detachedImport.status, 201);
  assert.equal((await detachedImport.json()).addedAnnotations, 1);
  assert.deepEqual(await (await annotationLink(detachedScope, previousId, savedLink)).json(),
    {id: currentId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});

  await receiving.markDuplicate(currentId, randomUUID(), {baseRevision: detached.revision, target: newest, targetRevision: 1});
  await receiving.markDuplicate(sibling, randomUUID(), {baseRevision: 1, target: newest, targetRevision: 1});
  const unrelatedArchive = "00000000-0000-4000-8000-000000000001";
  await receiving.put(unrelatedArchive, randomUUID(), 0, {type: "book", title: "Unrelated archived copy", attachments: [carriedPdf]});
  await receiving.markDuplicate(unrelatedArchive, randomUUID(), {baseRevision: 1, target: unrelatedCopy, targetRevision: 1});
  assert.deepEqual(await (await link(receivingScope, newest, sha(pdf))).json(),
    {id: sibling, matchedBy: "duplicate", attachmentAvailable: true});
  assert.deepEqual(await (await link(receivingScope, previousId, sha(pdf))).json(),
    {id: sibling, matchedBy: "alias", attachmentAvailable: true});
  assert.deepEqual(await (await annotationLink(receivingScope, randomUUID(), {attachment: sha(pdf), doi: published.DOI})).json(),
    {id: sibling, matchedBy: "doi", attachmentAvailable: true});
  const recoveredLink = await annotationLink(receivingScope, previousId, savedLink);
  assert.equal(recoveredLink.status, 200);
  assert.deepEqual(await recoveredLink.json(), anchored);

  const retargeted = await request(receivingScope, `/items/${newest}/package?archivedPdfs=true&annotations=true`);
  assert.equal(retargeted.status, 200);
  const finalScope = randomUUID();
  await open(finalScope, restoreUrl);
  const transferred = await send(finalScope, Buffer.from(await retargeted.arrayBuffer()));
  assert.equal(transferred.status, 201);
  assert.equal((await transferred.json()).addedAnnotations, 1);
  assert.deepEqual(await (await annotationLink(finalScope, previousId, savedLink)).json(),
    {id: newest, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: newMark, page: 2}});

  const [webId, enrichedId, chapterId] = Array.from({length: 3}, randomUUID);
  const notesUrl = "https://repository.example/expedition/notes";
  await source.put(webId, randomUUID(), 0, {type: "webpage", title: "Earlier notes", URL: notesUrl + "#field"});
  assert.equal((await request(sourceId, `/items/${webId}/pdf/${sha(pdf)}`, {method: "PUT", body: pdf, media: "application/pdf"})).status, 201);
  const webPackage = Buffer.from(await (await request(sourceId, `/items/${webId}/package`)).arrayBuffer());
  await receiving.put(enrichedId, randomUUID(), 0, {type: "webpage", title: "Curated field notes", URL: notesUrl, DOI: "10.5555/field-notes"});
  await receiving.put(chapterId, randomUUID(), 0, {type: "chapter", title: "Chapter on the shared page", URL: notesUrl});
  const receivedWebPackage = await send(receivingScope, webPackage);
  assert.equal(receivedWebPackage.status, 200);
  const {id: matchedReference, matchedBy, addedFiles} = await receivedWebPackage.json();
  assert.deepEqual({matchedReference, matchedBy, addedFiles}, {matchedReference: enrichedId, matchedBy: "url", addedFiles: 1});
  assert.deepEqual(await (await link(receivingScope, webId, sha(pdf))).json(),
    {id: enrichedId, matchedBy: "alias", attachmentAvailable: true});
  assert.equal((await receiving.get(enrichedId)).data.DOI, "10.5555/field-notes");
  assert.equal((await receiving.get(chapterId)).data.attachments, undefined);
});

test("reference packages reconcile a changed citation type using the same URL and verified PDF", async t => {
  const [sourceId, targetId, token] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-package-capture-"));
  const source = await openLibrary(process.env.DATABASE_URL, sourceId);
  const target = await openLibrary(process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL, targetId);
  const contexts = new Map([[sourceId, source], [targetId, target]].map(([scope, library]) =>
    [scope, libraryContext(library, scope, tokenDigest(token), root)]));
  const server = apiServer(scope => contexts.get(scope), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await Promise.all([source.close(), target.close()]);
    await rm(root, {recursive: true, force: true});
  });

  const request = (scope, path, {method = "GET", body, media, key = randomUUID()} = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${scope}${path}`, {method, body,
      headers: {authorization: "Bearer " + token, "idempotency-key": key, ...(media && {"content-type": media})}});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const digest = sha(pdf);
  async function addPdf(scope, id, bytes = pdf) {
    const response = await request(scope, `/items/${id}/pdf/${sha(bytes)}`,
      {method: "PUT", body: bytes, media: "application/pdf"});
    assert.equal(response.status, 201);
    await response.body.cancel();
  }
  async function transfer(id, {annotations = false} = {}) {
    const exported = await request(sourceId, `/items/${id}/package?annotations=${annotations}`);
    assert.equal(exported.status, 200);
    const body = Buffer.from(await exported.arrayBuffer());
    const key = randomUUID();
    return () => request(targetId, "/reference-packages", {method: "POST", body, media: "application/zip", key});
  }

  for (const incomingIsRich of [true, false]) {
    const [incomingId, localId, annotationId] = Array.from({length: 3}, randomUUID);
    const URL = "https://publisher.example/archive/" + incomingId;
    const DOI = "10.5555/edition-" + incomingId;
    const rich = {type: "paper-conference", DOI};
    const generic = {type: "webpage"};
    const incoming = {title: "Publisher description", URL: URL + "#download", ...(incomingIsRich ? rich : generic)};
    const saved = {title: "Local edited title", URL, publisher: "Local catalogue", ...(incomingIsRich ? generic : rich)};
    await source.put(incomingId, randomUUID(), 0, incoming);
    await target.put(localId, randomUUID(), 0, saved);
    await addPdf(sourceId, incomingId);
    await addPdf(targetId, localId);

    const mark = await request(sourceId, `/items/${incomingId}/annotations/${annotationId}`, {method: "PUT",
      media: "application/json", body: JSON.stringify({baseRevision: 0, attachment: digest, page: 1,
        kind: "page-note", comment: "Reading note from the publisher capture"})});
    assert.equal(mark.status, 200);
    await mark.body.cancel();
    const send = await transfer(incomingId, {annotations: true});
    const imported = await send();
    assert.equal(imported.status, 200);
    const receipt = await imported.json();
    assert.equal(receipt.id, localId);
    assert.equal(receipt.matchedBy, "attachment");
    assert.equal(receipt.addedFiles, 0);
    assert.equal(receipt.addedAnnotations, 1);
    assert.deepEqual(await (await send()).json(), receipt);
    assert.equal((await request(targetId, `/items/${incomingId}`)).status, 404);
    const local = await target.get(localId);
    assert.deepEqual(Object.fromEntries(Object.keys(saved).map(key => [key, local.data[key]])), saved);
    if (incomingIsRich) {
      assert.equal(local.data.DOI, undefined);
      assert.deepEqual(await target.resolveReferenceLink(randomUUID(), digest, null, {doi: DOI}),
        {id: localId, matchedBy: "alias", attachmentAvailable: true});
    }
    assert.deepEqual(await target.resolveReferenceLink(incomingId, digest),
      {id: localId, matchedBy: "alias", attachmentAvailable: true});
    assert.deepEqual(await target.resolveReferenceLink(incomingId, digest, annotationId),
      {id: localId, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: annotationId, page: 1}});
  }

  const changedPdf = Buffer.concat([pdf, Buffer.from("\n% Another edition\n")]);
  const rejected = [
    {name: "different URL", local: {URL: "https://publisher.example/unrelated"}},
    {name: "different PDF", bytes: changedPdf},
    {name: "different ISBN", incoming: {ISBN: "9780306406157"}, local: {ISBN: "9780140328721"}},
    {name: "different DOI", local: {DOI: "10.5555/other-record"}},
    {name: "distinct specialist type", local: {type: "chapter"}},
    {name: "unverified PDF", unverified: Buffer.from("A text attachment labelled as a PDF.")},
    {name: "multiple matching PDF references", many: true},
    {name: "matching reference in Trash", trashed: true},
    {name: "DOI recorded against another reference", reviewed: true}
  ];
  for (const {name, incoming, local, bytes, unverified, many, trashed, reviewed} of rejected) {
    await t.test(name, async () => {
      const [incomingId, localId] = Array.from({length: 2}, randomUUID);
      const URL = "https://publisher.example/archive/" + incomingId;
      const DOI = "10.5555/edition-" + incomingId;
      const attachment = unverified && {sha256: sha(unverified), name: "Labelled.pdf", contentType: "application/pdf"};
      const files = attachment ? {attachments: [attachment]} : {};
      await source.put(incomingId, randomUUID(), 0, {title: "Publisher description", type: "paper-conference", DOI, URL, ...incoming, ...files});
      await target.put(localId, randomUUID(), 0, {title: "Local reference", type: "webpage", URL, ...local, ...files});
      if (unverified) {
        for (const scope of [sourceId, targetId]) {
          const uploaded = await request(scope, "/blobs/" + attachment.sha256,
            {method: "PUT", body: unverified, media: "application/octet-stream"});
          assert.equal(uploaded.status, 200);
          await uploaded.body.cancel();
        }
      } else {
        await addPdf(sourceId, incomingId);
        await addPdf(targetId, localId, bytes);
      }
      if (many) {
        const copy = randomUUID();
        await target.put(copy, randomUUID(), 0, {title: "Another generic capture", type: "document", URL});
        await addPdf(targetId, copy);
      }
      if (trashed) await target.setTrash(localId, randomUUID(), {baseRevision: 2, trashed: true});
      if (reviewed) {
        const retained = randomUUID();
        await target.put(retained, randomUUID(), 0, {title: "Previously reviewed article", type: "article"});
        const earlier = {id: randomUUID(), title: "Earlier DOI record", type: "paper-conference", DOI};
        await target.importReferencePackage(randomUUID(), sha(Buffer.from(earlier.id)), earlier, [], undefined, {aliases: [retained]});
      }

      const cursor = await target.changeCursor();
      const send = await transfer(incomingId);
      const result = await send();
      if (many || trashed || reviewed) {
        assert.equal(result.status, 409);
        await result.body.cancel();
        assert.equal(await target.changeCursor(), cursor);
        assert.equal((await request(targetId, `/items/${incomingId}`)).status, 404);
      } else {
        assert.equal(result.status, 201);
        assert.equal((await result.json()).id, incomingId);
      }
    });
  }
});

test("verified PDF imports make a generic attachment readable while keeping its local name", async t => {
  const [sourceId, targetId, sourceItem, targetItem, token] = Array.from({length: 5}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-generic-package-"));
  const source = await openLibrary(process.env.DATABASE_URL, sourceId);
  const target = await openLibrary(process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL, targetId);
  const contexts = new Map([[sourceId, source], [targetId, target]].map(([scope, library]) =>
    [scope, libraryContext(library, scope, tokenDigest(token), root)]));
  const server = apiServer(scope => contexts.get(scope), {ready: async () => true, provider: null, discover: null});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server.shutdown();
    await Promise.all([source.close(), target.close()]);
    await rm(root, {recursive: true, force: true});
  });

  const request = (scope, path, {method = "GET", body, media, key = randomUUID()} = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/libraries/${scope}${path}`, {method, body,
      headers: {authorization: "Bearer " + token, "idempotency-key": key, ...(media && {"content-type": media})}});
  const file = (scope, bytes, path = "/blobs/" + sha(bytes), media = "application/octet-stream") =>
    request(scope, path, {method: "PUT", body: bytes, media});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const laterPdf = Buffer.concat([pdf, Buffer.from("\n% Different PDF version\n")]);
  const mislabeled = Buffer.from("This is a text attachment with the wrong media type.");
  const [digest, laterDigest, textDigest] = [pdf, laterPdf, mislabeled].map(sha);
  for (const [scope, bytes] of [[sourceId, mislabeled], [targetId, pdf], [targetId, mislabeled], [targetId, laterPdf]]) {
    const uploaded = await file(scope, bytes);
    assert.equal(uploaded.status, 200);
    await uploaded.body.cancel();
  }
  const reference = {type: "book", DOI: "10.5555/recovered-media"};
  await source.put(sourceItem, randomUUID(), 0, {...reference, title: "Published edition",
    attachments: [{sha256: textDigest, name: "Catalogued as.pdf", contentType: "application/pdf"}]});
  const attached = await file(sourceId, pdf, "/items/" + sourceItem + "/pdf/" + digest, "application/pdf");
  assert.equal(attached.status, 201);
  await attached.body.cancel();
  const storedFiles = [[digest, "Local original"], [textDigest, "Local text"], [laterDigest, "Local second version"]]
    .map(([sha256, name]) => ({sha256, name, contentType: "application/octet-stream"}));
  await target.put(targetItem, randomUUID(), 0, {...reference, title: "Curated catalogue entry", attachments: storedFiles});
  assert.deepEqual(await target.resolveReferenceLink(targetItem, digest), {id: targetItem, matchedBy: "id", attachmentAvailable: false});

  const exported = await request(sourceId, "/items/" + sourceItem + "/package");
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("x-metis-reference-package-version"), "1");
  const body = Buffer.from(await exported.arrayBuffer());
  const key = randomUUID();
  const send = (requestKey = key) => request(targetId, "/reference-packages", {method: "POST", body, key: requestKey, media: "application/zip"});
  const result = await send();
  assert.equal(result.status, 200);
  const receipt = await result.json();
  assert.deepEqual(receipt, {id: targetItem, status: "present", revision: 2, matchedBy: "doi", addedFiles: 0, cursor: receipt.cursor});
  assert.deepEqual(await (await send()).json(), receipt);
  const recovered = await target.get(targetItem);
  assert.equal(recovered.data.title, "Curated catalogue entry");
  assert.deepEqual(recovered.data.attachments, [{...storedFiles[0], contentType: "application/pdf"}, ...storedFiles.slice(1)]);
  assert.deepEqual(await target.resolveReferenceLink(sourceItem, digest), {id: targetItem, matchedBy: "alias", attachmentAvailable: true});
  assert.equal((await target.jobs.claim({localOnly: true})).input.sources[0].sha256, digest);
  assert.equal(await target.jobs.claim({localOnly: true}), null);
  const freshImport = await (await send(randomUUID())).json();
  assert.equal(freshImport.revision, receipt.revision);

  const laterKey = randomUUID();
  const putLater = () => request(targetId, "/items/" + targetItem + "/pdf/" + laterDigest,
    {method: "PUT", body: laterPdf, media: "application/pdf", key: laterKey});
  const response = await putLater();
  assert.equal(response.status, 200);
  const second = await response.json();
  assert.equal(second.attached, false);
  assert.equal(second.revision, recovered.revision + 1);
  assert.deepEqual(await (await putLater()).json(), second);
  assert.deepEqual((await target.get(targetItem)).data.attachments.at(-1), {...storedFiles[2], contentType: "application/pdf"});
  assert.deepEqual(await target.resolveReferenceLink(sourceItem, laterDigest), {id: targetItem, matchedBy: "alias", attachmentAvailable: true});
  assert.equal((await target.jobs.claim({localOnly: true})).input.sources[0].sha256, laterDigest);
});

test("an older library writer cannot replace a transferred reference ID or acknowledge the write", async t => {
  const [scope, otherScope, canonical, alias, otherItem, writeKey] = Array.from({length: 6}, randomUUID);
  const db = database(process.env.DATABASE_URL);
  t.after(() => db.destroy());
  await db.migrate.latest();
  await db("metis_libraries").insert([{id: scope}, {id: otherScope}]);
  const library = libraryStore(db, scope);
  const reference = {type: "book", title: "Transferred study"};
  await library.put(canonical, randomUUID(), 0, reference);
  await library.put(otherItem, randomUUID(), 0, {...reference, title: "Separate study"});
  const cursor = await library.changeCursor();

  const aliasInserted = Promise.withResolvers(), finishTransfer = Promise.withResolvers();
  const transfer = libraryChange(db, scope, randomUUID(), ["transfer", alias], undefined, async (tx, changed) => {
    await addReferenceAliases(tx, scope, canonical, [alias], changed);
    aliasInserted.resolve();
    await finishTransfer.promise;
    return {id: canonical};
  });
  await Promise.race([aliasInserted.promise, transfer]);
  // Exercise the transaction used by a gateway that predates the application alias check.
  const legacyWrite = (library, key) => libraryChange(db, library, key, reference, undefined, async tx => {
    await tx("metis_items").insert({library, id: alias, title: reference.title, revision: 1, payload: JSON.stringify(reference)});
    return {id: alias};
  });
  const rejected = assert.rejects(legacyWrite(scope, writeKey), /cannot share the same ID/);
  finishTransfer.resolve();
  const [receipt] = await Promise.all([transfer, rejected]);
  assert.equal(await db("metis_changes").where({library: scope, request_id: writeKey}).first(), undefined);
  assert.equal(await db("metis_items").where({library: scope, id: alias}).first(), undefined);
  assert.deepEqual(await library.changes(cursor), [receipt]);
  assert.deepEqual(await library.resolveReferenceLink(alias), {id: canonical, matchedBy: "alias"});

  await assert.rejects(db(aliasTable).insert({library: scope, id: otherItem, item: canonical}), /cannot share the same ID/);
  await assert.rejects(db(aliasTable).where({library: scope, id: alias}).update({id: otherItem}), /cannot share the same ID/);
  await assert.rejects(db("metis_items").where({library: scope, id: otherItem}).update({id: alias}), /cannot share the same ID/);
  assert.equal((await legacyWrite(otherScope, writeKey)).id, alias);
});

test("package imports can reserve IDs concurrently in separate libraries", async t => {
  const db = database(process.env.DATABASE_URL, {maxConnections: 12});
  t.after(() => db.destroy());
  await db.migrate.latest();
  const scopes = Array.from({length: 12}, randomUUID);
  await db("metis_libraries").insert(scopes.map(id => ({id})));
  for (let round = 0; round < 6; round++) {
    const receipts = await Promise.all(scopes.map(scope => libraryStore(db, scope).importReferencePackage(
      randomUUID(), sha(Buffer.from(String(round))), {id: randomUUID(), type: "book", title: "Transferred study"},
      [], undefined, {aliases: [randomUUID()]})));
    assert.ok(receipts.every(({status}) => status === "imported"));
  }
});
