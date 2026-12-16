import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {buffer} from "node:stream/consumers";
import yazl from "yazl";
import {decodeTransfer, encodeTransfer} from "../../citations/manifest.mjs";
import {isUuid} from "../../service/errors.mjs";
import {httpErrorIdHeader} from "../../service/http-errors.mjs";
import {regionHeader} from "./read-continuity.mjs";

export async function referenceTransferProbe({request, checkAttachment, credential}) {
  const publishedId = randomUUID(), earlierId = randomUUID(), annotationId = randomUUID(), legacyId = randomUUID();
  const doi = "10.5555/metis-drill-" + publishedId;
  const earlierDoi = "10.5555/metis-drill-earlier-" + earlierId;
  const type = "article-journal";
  const title = "Reference captured in the receiving library";
  const comment = "Page note from the published reference";
  const fixture = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
  // Give each drill an independent PDF digest so publishing its replicas is part of the outage.
  const pdf = Buffer.concat([fixture, Buffer.from("\n% " + publishedId + "\n")]);
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const fingerprint = createHash("sha256").update(earlierDoi).digest("hex");
  const zip = new yazl.ZipFile();
  const manifest = {version: 2, reference: {id: publishedId, type, title: "Published reference", DOI: doi},
    referenceAliases: [earlierId], referenceAliasIdentifiers: [{id: earlierId, kind: "doi", value: fingerprint}],
    files: [{sha256, size: pdf.length, name: "regional-transfer.pdf", contentType: "application/pdf"}],
    annotations: [{id: annotationId, attachment: sha256, page: 1, kind: "page-note", comment}]};
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "reference.json");
  zip.addBuffer(pdf, "files/" + sha256);
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const capture = {method: "POST", key: randomUUID(), credential, body: {type, title, DOI: doi}};
  const earlierCapture = {method: "POST", key: randomUUID(), credential, body: {type, title: "Earlier publisher capture", DOI: earlierDoi}};
  const upload = {method: "PUT", key: randomUUID(), credential, media: "application/pdf", body: pdf};
  const uploadPath = `/capture/${earlierCapture.key}/pdf/${sha256}`;
  const transfer = {method: "POST", key: randomUUID(), media: "application/zip", body: bytes};
  const legacyPdf = `/items/${legacyId}/link?` + new URLSearchParams({doi: earlierDoi, attachment: sha256});
  const locator = {locator: "12", label: "page"};
  let captureReceipt, transferReceipt, earlierReceipt, uploadReceipt, marker;

  async function read(origin, region, path, options, status = 200) {
    const response = await request(origin, path, options);
    if (response.status !== status) {
      const id = response.headers.get(httpErrorIdHeader);
      await response.body?.cancel();
      const suffix = isUuid(id) ? ` (gateway error ID ${id})` : "";
      assert.equal(response.status, status, `Regional reference transfer expected HTTP ${status} for ${path}${suffix}`);
    }
    assert.equal(response.headers.get(regionHeader), region);
    return response.json();
  }

  async function verifyArchivedCapture(origin, region) {
    const archive = await read(origin, region, "/items/" + earlierReceipt.id);
    assert.equal(archive.trashed, true);
    assert.equal(archive.duplicateOf, captureReceipt.id);
  }

  return {
    attachment: {digest: sha256, size: pdf.length},
    async seed(origin, region) {
      captureReceipt = await read(origin, region, "/capture", capture, 201);
      assert.equal(captureReceipt.created, true);
      assert.equal(captureReceipt.revision, 1);
      await read(origin, region, legacyPdf, undefined, 404);
      const {styleVersion, localeVersion} = await read(origin, region, "/citations/styles");
      marker = encodeTransfer({version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
        items: [{id: legacyId, type, title: "Earlier cited reference", DOI: earlierDoi}],
        clusters: [{id: "earlier-citation", references: [{id: legacyId, ...locator}]}]});
    },
    async import(origin, region) {
      assert.deepEqual(await read(origin, region, "/receipts/" + capture.key, {credential}), captureReceipt);
      assert.deepEqual(await read(origin, region, "/capture", capture, 201), captureReceipt);
      transferReceipt = await read(origin, region, "/reference-packages", transfer);
      const {id, revision, status, matchedBy, addedFiles, addedAnnotations, existingAnnotations} = transferReceipt;
      assert.deepEqual({id, revision, status, matchedBy, addedFiles, addedAnnotations, existingAnnotations},
        {id: captureReceipt.id, revision: 2, status: "present", matchedBy: "doi", addedFiles: 1, addedAnnotations: 1, existingAnnotations: 0});
      return transferReceipt.cursor;
    },
    async indexedCursor(origin, region) {
      const {changes} = await read(origin, region, "/changes?after=" + transferReceipt.cursor);
      if (!changes.length) return null;
      assert.equal(changes.length, 1);
      const [change] = changes;
      assert.equal(BigInt(change.cursor), BigInt(transferReceipt.cursor) + 1n);
      assert.equal(change.kind, "pdf-index");
      assert.deepEqual(change.attachments, [{itemId: captureReceipt.id, sha256}]);
      return change.cursor;
    },
    async recapture(origin, region, after) {
      earlierReceipt = await read(origin, region, "/capture", earlierCapture, 201);
      assert.equal(earlierReceipt.created, true);
      assert.notEqual(earlierReceipt.id, captureReceipt.id);
      assert.equal(BigInt(earlierReceipt.cursor), BigInt(after) + 1n);
      uploadReceipt = await read(origin, region, uploadPath, upload);
      assert.deepEqual(uploadReceipt, {id: earlierReceipt.id, revision: transferReceipt.revision,
        cursor: String(BigInt(earlierReceipt.cursor) + 1n), sha256, attached: false, attachmentItem: captureReceipt.id});
      await verifyArchivedCapture(origin, region);
      return uploadReceipt.cursor;
    },
    async verify(origin, region) {
      const {id} = captureReceipt;
      const path = "/items/" + id;
      const link = "/items/" + publishedId + "/link";
      const pdfLink = "/items/" + earlierId + "/link?attachment=" + sha256;
      assert.deepEqual(await read(origin, region, link), {id, matchedBy: "alias"});
      assert.deepEqual(await read(origin, region, pdfLink), {id, matchedBy: "alias", attachmentAvailable: true});
      const historicalMatch = uploadReceipt ? "duplicate" : "alias";
      assert.deepEqual(await read(origin, region, legacyPdf), {id, matchedBy: historicalMatch, attachmentAvailable: true});
      assert.deepEqual(await read(origin, region, link + "?attachment=" + sha256 + "&annotation=" + annotationId),
        {id, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: annotationId, page: 1}});
      const relinked = await read(origin, region, "/citations/relink", {method: "POST", body: {markers: [marker]}});
      assert.deepEqual(relinked.sources, [{sourceId: legacyId, status: "linked", itemId: id, matchedBy: historicalMatch}]);
      const citation = decodeTransfer(relinked.occurrences[0].marker);
      assert.deepEqual(citation.items, [{id, type, title, DOI: doi}]);
      assert.deepEqual(citation.clusters, [{id: "earlier-citation", references: [{id, ...locator}]}]);
      const record = await read(origin, region, path);
      assert.equal(record.revision, transferReceipt.revision);
      assert.equal(record.data.title, title);
      assert.equal(record.data.DOI, doi);
      assert.deepEqual(record.data.attachments.map(file => file.sha256), [sha256]);
      const {annotations} = await read(origin, region, path + "/annotations?attachment=" + sha256 + "&page=1");
      assert.equal(annotations.length, 1);
      assert.equal(annotations[0].id, annotationId);
      assert.equal(annotations[0].comment, comment);
      await checkAttachment(origin, pdf, "/blobs/" + sha256, sha256, region);
      assert.deepEqual(await read(origin, region, "/receipts/" + capture.key, {credential}), captureReceipt);
      assert.deepEqual(await read(origin, region, "/receipts/" + transfer.key), transferReceipt);
      assert.deepEqual(await read(origin, region, "/capture", capture, 201), captureReceipt);
      assert.deepEqual(await read(origin, region, "/reference-packages", transfer), transferReceipt);
      if (uploadReceipt) {
        await verifyArchivedCapture(origin, region);
        assert.deepEqual(await read(origin, region, "/capture", earlierCapture, 201), earlierReceipt);
        assert.deepEqual(await read(origin, region, uploadPath, upload), uploadReceipt);
      }
    }
  };
}
