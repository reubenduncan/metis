import {ApiError, isUuid, uuid} from "./errors.mjs";
import {libraryChange, priorLibraryChange} from "./changes.mjs";
import {activePdfReferences, managedPdfDigests} from "./pdf-search.mjs";
import {uuidFromText} from "./identifiers.mjs";
import {validPdfRects} from "./pdf-locations.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {referenceAliases} from "./reference-aliases.mjs";

const digest = /^[a-f0-9]{64}$/;
const pageNumber = value => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;
const index = value => Number.isSafeInteger(value) && value >= 0;
export const packageAnnotationLimit = 1000;
const annotationBatchSize = 250;

function attachmentVersion(value) {
  if (typeof value !== "string" || !digest.test(value)) throw new ApiError(400, "Expected an attachment SHA-256 digest");
  return value;
}

function content(input) {
  const {kind, rects, quote = "", comment = ""} = input;
  if (!["highlight", "page-note"].includes(kind) || typeof quote !== "string" || quote.length > 10000 ||
      typeof comment !== "string" || comment.length > 10000) throw new ApiError(400, "Invalid annotation kind or text");
  if (kind === "page-note") {
    if (!comment.trim() || quote || rects !== undefined) throw new ApiError(400, "A page note requires a comment");
    return {kind, comment};
  }
  if (!quote.trim() || !validPdfRects(rects)) {
    throw new ApiError(400, "A highlight requires selected text and one or more PDF rectangles");
  }
  return {kind, quote, comment, rects};
}

function researchOrigin(input) {
  const {jobId, findingIndex, evidenceIndex, method, start, end, quote, model, ocrRects, sourceItem} = input ?? {};
  if (!isUuid(jobId) || !index(findingIndex) || findingIndex >= 64 || !index(evidenceIndex) ||
      !["pdf-text", "ocr"].includes(method) || !index(start) || !index(end) ||
      typeof quote !== "string" || !quote.trim() || quote.length > 10000 || end - start !== quote.length ||
      (ocrRects !== undefined && (method !== "ocr" || !validPdfRects(ocrRects))) ||
      (model !== undefined && (typeof model !== "string" || model.length > 500)) || (sourceItem !== undefined && !isUuid(sourceItem))) {
    throw new ApiError(400, "Invalid research evidence provenance");
  }
  return {jobId, findingIndex, evidenceIndex, method, start, end, quote,
    ...(model && {model}), ...(ocrRects && {ocrRects}), ...(sourceItem && {sourceItem})};
}

function portableContent(input) {
  const data = content(input);
  if (data.kind === "page-note" && input.researchEvidence !== undefined) data.researchEvidence = researchOrigin(input.researchEvidence);
  return data;
}

function preserveEvidenceSource(note, source, target) {
  const evidence = note.researchEvidence;
  if (!evidence || evidence.sourceItem || !source || source === target) return note;
  return {...note, researchEvidence: {...evidence, sourceItem: source}};
}

function annotationAnchor({id, item, attachment, page, revision}) {
  return {id, item, attachment, page, revision};
}

function evidenceNoteId(jobId, findingIndex, evidenceIndex) {
  return uuidFromText("metis:research-evidence:v1", JSON.stringify([jobId, findingIndex, evidenceIndex]));
}

function sameEvidencePassage(first, second) {
  return first.method === second.method && first.start === second.start && first.end === second.end && first.quote === second.quote;
}

function view(row) {
  return {...annotationAnchor(row), ...JSON.parse(row.payload)};
}

function hasAttachment(reference, attachment) {
  const files = JSON.parse(reference.payload).attachments;
  return Array.isArray(files) && files.some(file => file?.sha256 === attachment);
}

export function packagedAnnotations(input, pdfs) {
  if (!Array.isArray(input) || input.length > packageAnnotationLimit) {
    throw new ApiError(422, "Invalid reference package annotation count");
  }
  const ids = new Set();
  return input.map(annotation => {
    if (!annotation || !pdfs.has(annotation.attachment) || !pageNumber(annotation.page)) {
      throw new ApiError(422, "A packaged annotation must refer to a page of an included PDF");
    }
    const {id, attachment, page} = annotation;
    try {
      uuid(id);
      if (ids.has(id)) throw new ApiError(400, "Duplicate annotation ID");
      ids.add(id);
      return {id, attachment, page, ...portableContent(annotation)};
    } catch (error) {
      if (error instanceof ApiError) throw new ApiError(422, error.message);
      throw error;
    }
  });
}

export async function annotationsToInsert(tx, library, annotations, {verifyAnchors = false} = {}) {
  const missing = [];
  for (let offset = 0; offset < annotations.length; offset += annotationBatchSize) {
    const batch = annotations.slice(offset, offset + annotationBatchSize);
    const rows = await tx("metis_annotations").where({library}).whereIn("id", batch.map(({id}) => id)).select("id", "attachment", "page");
    const existing = new Map(rows.map(row => [row.id, row]));
    for (const annotation of batch) {
      const saved = existing.get(annotation.id);
      if (!saved) missing.push(annotation);
      else if (verifyAnchors && (saved.attachment !== annotation.attachment || saved.page !== annotation.page)) {
        throw new ApiError(409, "A packaged annotation ID is already used for another PDF or page", saved);
      }
    }
  }
  return missing;
}

export async function insertMissingAnnotations(tx, library, item, annotations, recordChanged, {verifyAnchors, sourceItem} = {}) {
  // Keep existing UUIDs, including tombstones, across repeated imports and shard moves.
  const missing = await annotationsToInsert(tx, library, annotations, {verifyAnchors});
  for (let offset = 0; offset < missing.length; offset += annotationBatchSize) {
    const added = missing.slice(offset, offset + annotationBatchSize).map(({id, attachment, page, ...payload}) =>
      ({library, id, item, attachment, page, revision: 1, payload: JSON.stringify(preserveEvidenceSource(payload, sourceItem, item))}));
    await tx("metis_annotations").insert(added);
    for (const {id} of added) recordChanged("annotations", id);
  }
  return missing.length;
}

export async function* movedAnnotationDigests(tx, library, items, packaged) {
  const activeCopy = tx("metis_pdf_links as file").where("file.library", library)
    .whereColumn("file.sha256", "marks.attachment")
    .join("metis_items as holder", join => join.on("holder.library", "file.library").on("holder.id", "file.item"))
    .where("holder.trashed", false).select("file.item");
  for (let offset = 0; offset < items.length; offset += 64) {
    const batch = items.slice(offset, offset + 64);
    let after;
    do {
      const query = tx("metis_annotations as marks").where({"marks.library": library, "marks.deleted": false})
        .whereIn("marks.item", batch).whereNotIn("marks.attachment", [...packaged]).whereExists(activeCopy)
        .distinct("marks.attachment").orderBy("marks.attachment").limit(64);
      if (after) query.where("marks.attachment", ">", after);
      const rows = await query;
      for (const {attachment} of rows) yield attachment;
      after = rows.length === 64 ? rows.at(-1).attachment : null;
    } while (after);
  }
}

export async function exportPackageAnnotations(tx, library, targetItem, items, pdfs, byteLimit) {
  if (!pdfs.size) return [];
  const result = [];
  const digests = [...pdfs];
  let bytes = 0;
  for (let offset = 0; offset < items.length; offset += 64) {
    const batch = items.slice(offset, offset + 64);
    let after;
    do {
      const query = tx("metis_annotations").where({library, deleted: false}).whereIn("item", batch)
        .whereIn("attachment", digests).orderBy("id").limit(64);
      if (after) query.where("id", ">", after);
      const rows = (await query.select("id", "item", "attachment", "page", "payload"))
        .map(({payload, ...row}) => ({...row, note: portableContent(JSON.parse(payload))}));
      const jobs = [...new Set(rows.flatMap(({note: {researchEvidence: evidence}}) =>
        evidence && !evidence.sourceItem ? [evidence.jobId] : []))];
      const localFindings = new Map();
      if (jobs.length) {
        const completed = await tx("metis_jobs").where({library, state: "succeeded"}).whereNotIn("mode", ["extract", "discover"])
          .whereIn("id", jobs).select("id", "output");
        for (const {id, output} of completed) localFindings.set(id, JSON.parse(output)?.findings);
      }
      for (const {id, item, attachment, page, note: original} of rows) {
        const evidence = original.researchEvidence;
        const pinned = evidence && localFindings.get(evidence.jobId)?.[evidence.findingIndex]?.evidence?.[evidence.evidenceIndex];
        const source = isUuid(pinned?.itemId) && pinned.sha256 === attachment && pinned.page === page &&
          sameEvidencePassage(evidence, pinned) && id === evidenceNoteId(evidence.jobId, evidence.findingIndex, evidence.evidenceIndex)
          ? pinned.itemId : item;
        const note = preserveEvidenceSource(original, source, targetItem);
        const entry = {id, attachment, page, ...note};
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (result.length === packageAnnotationLimit || bytes > byteLimit) {
          throw new ApiError(413, "The packaged PDF annotations exceed the reference package limits");
        }
        result.push({item, entry});
      }
      after = rows.length === 64 ? rows.at(-1).id : null;
    } while (after);
  }
  const itemOrder = new Map(items.map((item, index) => [item, index]));
  const pdfOrder = new Map(digests.map((digest, index) => [digest, index]));
  return result.sort((a, b) => itemOrder.get(a.item) - itemOrder.get(b.item) ||
    pdfOrder.get(a.entry.attachment) - pdfOrder.get(b.entry.attachment)).map(({entry}) => entry);
}

function zoteroAnnotation(mark, attachment) {
  if (!isUuid(mark?.id) || ![1, 2].includes(mark.type) || typeof mark.position !== "string") return null;
  try {
    const {pageIndex, rects} = JSON.parse(mark.position) ?? {};
    if (!Number.isSafeInteger(pageIndex) || !pageNumber(pageIndex + 1) || pageIndex < 0) return null;
    const data = mark.type === 1 ? {kind: "highlight", quote: mark.text ?? "", comment: mark.comment ?? "", rects}
      : {kind: "page-note", comment: mark.comment ?? ""};
    return {id: mark.id, attachment, page: pageIndex + 1, ...content(data)};
  } catch (error) {
    if (error instanceof ApiError || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function annotations(db, library) {
  const rows = () => db("metis_annotations").where({library});
  const reference = (tx, item) => tx("metis_items").where({library, id: item}).first("payload", "trashed", "revision", "duplicate_of");

  async function retainedReference(tx, item, source) {
    if (source?.duplicate_of) return (await duplicateTargets(tx, library, [[item, source.duplicate_of]])).get(item);
    if (!source) return (await referenceAliases(tx, library, [item])).get(item);
  }

  async function matchesEvidenceNote(tx, row, evidence, jobId, {findingIndex, evidenceIndex}, transfers = new Map()) {
    const {itemId, sha256, page} = evidence;
    if (row.attachment !== sha256 || row.page !== page) return false;
    const saved = JSON.parse(row.payload).researchEvidence;
    if (saved?.jobId !== jobId || saved.findingIndex !== findingIndex || saved.evidenceIndex !== evidenceIndex) return false;
    if ((saved.sourceItem ?? row.item) === itemId) return true;
    if (saved.sourceItem || !sameEvidencePassage(saved, evidence)) return false;
    // Earlier packages left the source implicit. Recover it through the saved reference relationship.
    let target = transfers.get(itemId);
    if (!target) {
      target = tx("metis_items").where({library, id: itemId}).first("duplicate_of")
        .then(source => retainedReference(tx, itemId, source));
      transfers.set(itemId, target);
    }
    return await target === row.item;
  }

  async function evidenceTarget(tx, item, attachment) {
    const source = await reference(tx, item);
    if (source && !source.trashed && hasAttachment(source, attachment)) return item;
    const retained = await retainedReference(tx, item, source);
    if (retained) {
      const current = await reference(tx, retained);
      if (current && !current.trashed && hasAttachment(current, attachment)) return retained;
    }
    const copies = await activePdfReferences(tx, library, attachment, 2);
    if (copies.length > 1) throw new ApiError(409, "The cited PDF is attached to multiple active references");
    if (copies.length) return copies[0];
    if (!source) throw new ApiError(404, "Reference not found");
    if (source.trashed) throw new ApiError(409, "Restore this reference from Trash before saving evidence");
    throw new ApiError(409, "The cited PDF version is no longer attached");
  }

  return {
    async researchEvidenceNotes(job) {
      if (job.state !== "succeeded" || !Array.isArray(job.result?.findings)) return [];
      const candidates = new Map();
      for (const [findingIndex, finding] of job.result.findings.entries()) {
        for (const [evidenceIndex, evidence] of (finding.evidence ?? []).entries()) {
          candidates.set(evidenceNoteId(job.id, findingIndex, evidenceIndex), {findingIndex, evidenceIndex, evidence});
        }
      }
      const ids = [...candidates.keys()];
      const notes = [];
      const transfers = new Map();
      for (let offset = 0; offset < ids.length; offset += annotationBatchSize) {
        const saved = await rows().whereIn("id", ids.slice(offset, offset + annotationBatchSize));
        for (const row of saved) {
          const {evidence, ...indexes} = candidates.get(row.id);
          if (!await matchesEvidenceNote(db, row, evidence, job.id, indexes, transfers)) continue;
          notes.push({...indexes, ...annotationAnchor(row), ...(row.deleted && {deleted: true})});
        }
      }
      return notes.sort((a, b) => a.findingIndex - b.findingIndex || a.evidenceIndex - b.evidenceIndex);
    },
    saveResearchEvidence(job, requestId, {findingIndex, evidenceIndex}, actor, ensureFile) {
      if (!index(findingIndex) || findingIndex >= 64 || !index(evidenceIndex)) throw new ApiError(400, "Choose a finding and its evidence index");
      if (job.state !== "succeeded") throw new ApiError(409, "The research job must finish before saving evidence");
      const finding = job.result?.findings?.[findingIndex];
      const evidence = finding?.evidence?.[evidenceIndex];
      if (!evidence) throw new ApiError(404, "Research evidence not found");
      const {itemId: item, sha256: attachment, page} = evidence;
      if (!isUuid(item) || typeof attachment !== "string" || !digest.test(attachment) || !pageNumber(page) ||
          !job.input.sources.some(source => source.itemId === item && source.sha256 === attachment)) {
        throw new ApiError(422, "Research evidence is missing its pinned PDF page");
      }
      const origin = researchOrigin({...evidence, jobId: job.id, findingIndex, evidenceIndex, sourceItem: undefined,
        model: typeof job.result.model === "string" ? job.result.model.slice(0, 500) : undefined});
      const data = content({kind: "page-note", comment: finding.claim});
      const command = ["research-evidence", job.id, findingIndex, evidenceIndex];
      const id = evidenceNoteId(job.id, findingIndex, evidenceIndex);
      return libraryChange(db, library, requestId, command, actor, async (tx, recordChanged) => {
        const existing = await tx("metis_annotations").where({library, id}).first();
        if (existing) {
          if (!await matchesEvidenceNote(tx, existing, evidence, job.id, {findingIndex, evidenceIndex})) {
            throw new ApiError(409, "Annotation ID is in use by another note");
          }
          return {kind: "annotation", ...annotationAnchor(existing), created: false, ...(existing.deleted && {deleted: true})};
        }
        const target = await evidenceTarget(tx, item, attachment);
        await ensureFile(attachment);
        const payload = preserveEvidenceSource({...data, researchEvidence: origin}, item, target);
        const note = {id, item: target, attachment, page, revision: 1};
        await tx("metis_annotations").insert({library, ...note, payload: JSON.stringify(payload)});
        recordChanged("annotations", id);
        return {kind: "annotation", ...note, created: true};
      }, {journal: null});
    },
    async importZotero(item, requestId, actor, checkPdf) {
      uuid(item);
      const payload = ["zotero-annotations", item];
      const prior = await priorLibraryChange(db, library, requestId, payload);
      if (prior) return prior;
      const record = await reference(db, item);
      if (!record) throw new ApiError(404, "Reference not found");
      if (record.trashed) throw new ApiError(409, "Restore this reference from Trash before importing annotations");
      const data = JSON.parse(record.payload);
      if (!isUuid(data.zotero?.origin)) throw new ApiError(422, "The reference has no Zotero import metadata");
      const pdfs = managedPdfDigests(data);
      const verified = new Map();
      const marks = new Map();
      let skippedAnnotations = 0;
      for (const file of Array.isArray(data.attachments) ? data.attachments : []) {
        if (!Array.isArray(file?.annotations)) continue;
        for (const original of file.annotations) {
          const mark = pdfs.has(file.sha256) && zoteroAnnotation(original, file.sha256);
          if (!mark || marks.has(mark.id)) { skippedAnnotations++; continue; }
          if (!verified.has(file.sha256)) verified.set(file.sha256, await checkPdf(file.sha256));
          if (verified.get(file.sha256)) marks.set(mark.id, mark);
          else skippedAnnotations++;
        }
      }
      return libraryChange(db, library, requestId, payload, actor, async (tx, recordChanged) => {
        const current = await reference(tx, item);
        if (current?.trashed || current?.revision !== record.revision) throw new ApiError(409, "Reference changed while reading Zotero annotations");
        const addedAnnotations = await insertMissingAnnotations(tx, library, item, [...marks.values()], recordChanged);
        return {kind: "zotero-annotations", id: item, revision: current.revision, addedAnnotations,
          existingAnnotations: marks.size - addedAnnotations, skippedAnnotations};
      }, {journal: null});
    },
    async list(item, {attachment, page = null, after, focus = null}) {
      uuid(item);
      attachmentVersion(attachment);
      if (page !== null && !pageNumber(page)) throw new ApiError(400, "Invalid page number");
      if (focus !== null) uuid(focus);
      if (!await reference(db, item)) throw new ApiError(404, "Reference not found");
      const matching = rows().where({item, attachment, deleted: false});
      if (page !== null) matching.where({page});
      const query = matching.clone().orderBy("id").limit(101);
      if (after) query.where("id", ">", uuid(after));
      const result = await query;
      const focused = focus && (result.find(row => row.id === focus) ?? await matching.where({id: focus}).first());
      return {annotations: result.slice(0, 100).map(view), next: result.length > 100 ? result[99].id : null,
        ...(focus && {focusedAnnotation: focused ? view(focused) : null})};
    },
    async write(item, id, requestId, input, actor, {remove = false, ensureFile = async () => {}} = {}) {
      uuid(item);
      uuid(id);
      const {baseRevision} = input;
      if (!Number.isSafeInteger(baseRevision) || baseRevision < (remove ? 1 : 0)) {
        throw new ApiError(400, "Invalid annotation base revision");
      }
      const attachment = remove ? null : attachmentVersion(input.attachment);
      const page = remove ? null : input.page;
      if (!remove && !pageNumber(page)) throw new ApiError(400, "Invalid page number");
      const data = remove ? null : content(input);
      return libraryChange(db, library, requestId, ["annotation", item, id, baseRevision, attachment, page, data, remove], actor, async tx => {
        const source = await reference(tx, item);
        if (!source) throw new ApiError(404, "Reference not found");
        if (source.trashed) throw new ApiError(409, "Restore this reference from Trash before editing annotations");
        const query = tx("metis_annotations").where({library, id});
        const existing = await query.clone().first();
        if (existing && existing.item !== item) throw new ApiError(409, "Annotation ID belongs to another reference");
        if (existing?.deleted) throw new ApiError(409, "Annotation was deleted", {deleted: annotationAnchor(existing)});
        if ((existing?.revision ?? 0) !== baseRevision) {
          throw new ApiError(409, "Annotation revision conflict", existing ? {current: view(existing)} : undefined);
        }
        const revision = baseRevision + 1;
        if (remove) {
          await query.update({deleted: true, revision});
          return {kind: "annotation", id, item, attachment: existing.attachment, page: existing.page, revision, deleted: true};
        }
        if (existing && (existing.attachment !== attachment || existing.page !== page)) {
          throw new ApiError(409, "An annotation cannot move to a different attachment version or page");
        }
        if (!existing) {
          if (!hasAttachment(source, attachment)) {
            throw new ApiError(404, "Attachment version is not linked to this reference");
          }
          await ensureFile(attachment);
        }
        const researchEvidence = existing && JSON.parse(existing.payload).researchEvidence;
        const record = {revision, payload: JSON.stringify({...data, ...(researchEvidence && {researchEvidence})})};
        if (existing) await query.update(record);
        else await tx("metis_annotations").insert({library, id, item, attachment, page, ...record});
        return {kind: "annotation", id, item, attachment, page, revision};
      }, {journal: () => ["annotations", id]});
    }
  };
}
