import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {buffer} from "node:stream/consumers";
import yazl from "yazl";
import {regionHeader} from "./read-continuity.mjs";

export async function referenceTransferProbe({request, checkAttachment, credential}) {
  const publishedId = randomUUID(), earlierId = randomUUID(), annotationId = randomUUID();
  const doi = "10.5555/metis-drill-" + publishedId;
  const title = "Reference captured in the receiving library";
  const comment = "Page note from the published reference";
  const fixture = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
  // Give each drill an independent PDF digest so publishing its replicas is part of the outage.
  const pdf = Buffer.concat([fixture, Buffer.from("\n% " + publishedId + "\n")]);
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const zip = new yazl.ZipFile();
  const manifest = {version: 2, reference: {id: publishedId, type: "article-journal", title: "Published reference", DOI: doi},
    referenceAliases: [earlierId], files: [{sha256, size: pdf.length, name: "regional-transfer.pdf", contentType: "application/pdf"}],
    annotations: [{id: annotationId, attachment: sha256, page: 1, kind: "page-note", comment}]};
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "reference.json");
  zip.addBuffer(pdf, "files/" + sha256);
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const capture = {method: "POST", key: randomUUID(), credential, body: {type: "article-journal", title, DOI: doi}};
  const transfer = {method: "POST", key: randomUUID(), media: "application/zip", body: bytes};
  let captureReceipt, transferReceipt;

  async function read(origin, region, path, options, status = 200) {
    const response = await request(origin, path, options);
    assert.equal(response.status, status, `Regional reference transfer expected HTTP ${status} for ${path}`);
    assert.equal(response.headers.get(regionHeader), region);
    return response.json();
  }

  return {
    async seed(origin, region) {
      captureReceipt = await read(origin, region, "/capture", capture, 201);
      assert.equal(captureReceipt.created, true);
      assert.equal(captureReceipt.revision, 1);
    },
    async import(origin, region) {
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
    async verify(origin, region) {
      const {id} = captureReceipt;
      const path = "/items/" + id;
      const link = "/items/" + publishedId + "/link";
      const pdfLink = "/items/" + earlierId + "/link?attachment=" + sha256;
      assert.deepEqual(await read(origin, region, link), {id, matchedBy: "alias"});
      assert.deepEqual(await read(origin, region, pdfLink), {id, matchedBy: "alias", attachmentAvailable: true});
      assert.deepEqual(await read(origin, region, link + "?attachment=" + sha256 + "&annotation=" + annotationId),
        {id, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: annotationId, page: 1}});
      const record = await read(origin, region, path);
      assert.equal(record.revision, transferReceipt.revision);
      assert.equal(record.data.title, title);
      assert.equal(record.data.DOI, doi);
      assert.deepEqual(record.data.attachments.map(file => file.sha256), [sha256]);
      const {annotations} = await read(origin, region, path + "/annotations?attachment=" + sha256 + "&page=1");
      assert.equal(annotations.length, 1);
      assert.equal(annotations[0].id, annotationId);
      assert.equal(annotations[0].comment, comment);
      await checkAttachment(origin, pdf, "/blobs/" + sha256, sha256);
      assert.deepEqual(await read(origin, region, "/capture", capture, 201), captureReceipt);
      assert.deepEqual(await read(origin, region, "/reference-packages", transfer), transferReceipt);
    }
  };
}
