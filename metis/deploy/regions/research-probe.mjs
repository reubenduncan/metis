import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {regionHeader} from "./read-continuity.mjs";

export async function regionalResearchProbe({request, checkAttachment, waitFor, credential}) {
  const itemId = randomUUID();
  const fixture = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
  const pdf = Buffer.concat([fixture, Buffer.from("\n% " + itemId + "\n")]);
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const item = "/items/" + itemId;
  const blob = "/blobs/" + sha256;
  const reader = {credential};
  const saved = [];

  async function read(origin, region, path, options, status = 200) {
    const response = await request(origin, path, options);
    const reached = response.headers.get(regionHeader);
    if (response.status !== status || reached !== region) await response.body?.cancel();
    assert.equal(response.status, status, `Research probe expected HTTP ${status} for ${path}`);
    assert.equal(reached, region, `Research probe did not reach region ${region} for ${path}`);
    return response.json();
  }

  return {
    attachment: {digest: sha256, size: pdf.length},
    async seed(origin, region) {
      const {modes} = await read(origin, region, "/research/capabilities", reader);
      assert.ok(modes.includes("summarise"), "The drill library needs an enabled summary model");
      await read(origin, region, item, {method: "PUT", key: randomUUID(), body: {baseRevision: 0,
        data: {type: "report", title: "Regional research canary"}}});
      const {cursor} = await read(origin, region, `${item}/pdf/${sha256}`,
        {method: "PUT", key: randomUUID(), body: pdf, media: "application/pdf"}, 201);
      let after = cursor;
      await waitFor("waiting for the research canary PDF index", async () => {
        const {changes} = await read(origin, region, "/changes?after=" + after);
        after = changes.at(-1)?.cursor ?? after;
        return changes.some(change => change.kind === "pdf-index" &&
          change.attachments.some(source => source.itemId === itemId && source.sha256 === sha256));
      });
    },
    async run(origin, region) {
      const id = randomUUID(), path = "/jobs/" + id;
      const submission = {method: "POST", key: id, body: {mode: "summarise",
        question: "How does Zotero help with research sources? Quote the PDF as evidence.",
        sources: [{itemId, sha256, pageRange: {from: 1, to: 1}}]}};
      const started = performance.now();
      const queued = await read(origin, region, "/jobs", submission, 202);
      assert.equal(queued.id, id);
      assert.equal(queued.state, "queued");
      const job = await waitFor("waiting for the regional summary in " + region, async () => {
        const status = await read(origin, region, path, reader);
        return ["queued", "running"].includes(status.state) ? null : status;
      });
      assert.equal(job.state, "succeeded", "Regional summary ended in state " + job.state);
      const completionMs = Math.round(performance.now() - started);
      assert.equal(job.id, id);
      assert.ok(job.attempts >= 1);
      const {model, findings} = job.result ?? {};
      assert.ok(typeof model === "string" && model.trim(), "Regional summary must identify its model");
      const finding = findings?.[0], evidence = finding?.evidence?.[0];
      assert.ok(finding?.claim && evidence?.quote, "Regional summary must cite evidence");
      assert.deepEqual([evidence.itemId, evidence.sha256, evidence.page, evidence.method], [itemId, sha256, 1, "pdf-text"]);
      assert.ok(Number.isSafeInteger(evidence.start) && evidence.start >= 0);
      assert.equal(evidence.end - evidence.start, evidence.quote.length);
      const selection = {findingIndex: 0, evidenceIndex: 0};
      const save = {method: "POST", key: randomUUID(), body: selection};
      const receipt = await read(origin, region, path + "/annotations", save);
      const {id: noteId, item: attachedItem, attachment, page, revision, created} = receipt;
      assert.ok(noteId);
      assert.deepEqual({attachedItem, attachment, page, revision, created},
        {attachedItem: itemId, attachment: sha256, page: 1, revision: 1, created: true});
      const anchor = {...selection, id: noteId, item: itemId, attachment, page, revision};
      const cite = {jobId: id, ...selection, model: model.slice(0, 500),
        method: evidence.method, start: evidence.start, end: evidence.end, quote: evidence.quote};
      saved.push({path, job, submission, save, receipt, anchor, cite, claim: finding.claim});
      return {cursor: receipt.cursor, details: {region, jobId: id, model, attempts: job.attempts, completionMs, annotationId: noteId}};
    },
    async verify(origin, region) {
      await checkAttachment(origin, pdf, blob, sha256, region);
      for (const {path, job, submission, save, receipt, anchor, cite, claim} of saved) {
        const {id, page} = anchor;
        assert.deepEqual(await read(origin, region, path, reader), {...job, savedEvidence: [anchor]});
        const link = item + "/link?" + new URLSearchParams({attachment: sha256, annotation: id});
        assert.deepEqual(await read(origin, region, link, reader), {id: itemId, matchedBy: "annotation",
          attachmentAvailable: true, annotation: {id, page}});
        const marks = item + "/annotations?" + new URLSearchParams({attachment: sha256, page, focus: id});
        const {focusedAnnotation} = await read(origin, region, marks, reader);
        assert.deepEqual(focusedAnnotation, {id, item: itemId, attachment: sha256, page, revision: 1,
          kind: "page-note", comment: claim, researchEvidence: cite});
        assert.deepEqual(await read(origin, region, "/receipts/" + save.key), receipt);
        assert.deepEqual(await read(origin, region, "/jobs", submission, 202), job);
      }
    }
  };
}
