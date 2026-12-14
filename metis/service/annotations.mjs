import {ApiError, isUuid, uuid} from "./errors.mjs";
import {libraryChange, priorLibraryChange} from "./changes.mjs";
import {managedPdfDigests} from "./pdf-search.mjs";

const digest = /^[a-f0-9]{64}$/;
const coordinate = value => Number.isFinite(value) && Math.abs(value) < 10_000_000;
const pageNumber = value => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;
export const packageAnnotationLimit = 1000;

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
  if (!quote.trim() || !Array.isArray(rects) || !rects.length || rects.length > 64 || rects.some(rect =>
    !Array.isArray(rect) || rect.length !== 4 || !rect.every(coordinate) || rect[0] >= rect[2] || rect[1] >= rect[3])) {
    throw new ApiError(400, "A highlight requires selected text and one or more PDF rectangles");
  }
  return {kind, quote, comment, rects};
}

function view(row) {
  return {id: row.id, item: row.item, attachment: row.attachment, page: row.page,
    revision: row.revision, ...JSON.parse(row.payload)};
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
      return {id, attachment, page, ...content(annotation)};
    } catch (error) {
      if (error instanceof ApiError) throw new ApiError(422, error.message);
      throw error;
    }
  });
}

export async function insertMissingAnnotations(tx, library, item, annotations, recordChanged) {
  // Keep existing UUIDs, including tombstones, across repeated imports and shard moves.
  let count = 0;
  for (let offset = 0; offset < annotations.length; offset += 250) {
    const batch = annotations.slice(offset, offset + 250);
    const existing = new Set(await tx("metis_annotations").where({library}).whereIn("id", batch.map(({id}) => id)).pluck("id"));
    const added = batch.filter(({id}) => !existing.has(id)).map(({id, attachment, page, ...payload}) =>
      ({library, id, item, attachment, page, revision: 1, payload: JSON.stringify(payload)}));
    if (added.length) await tx("metis_annotations").insert(added);
    for (const {id} of added) recordChanged("annotations", id);
    count += added.length;
  }
  return count;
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
  const reference = (tx, item) => tx("metis_items").where({library, id: item}).first("payload", "trashed", "revision");
  return {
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
    async exportPackage(item, pdfs, byteLimit) {
      const result = [];
      let bytes = 0;
      for (const attachment of pdfs) {
        let after;
        do {
          const query = rows().where({item, attachment, deleted: false}).orderBy("id").limit(64);
          if (after) query.where("id", ">", after);
          const page = await query.select("id", "page", "payload");
          for (const row of page) {
            const entry = {id: row.id, attachment, page: row.page, ...content(JSON.parse(row.payload))};
            bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
            if (result.length === packageAnnotationLimit || bytes > byteLimit) {
              throw new ApiError(413, "The packaged PDF annotations exceed the reference package limits");
            }
            result.push(entry);
          }
          after = page.length === 64 ? page.at(-1).id : null;
        } while (after);
      }
      return result;
    },
    async list(item, {attachment, page = null, after}) {
      uuid(item);
      attachmentVersion(attachment);
      if (page !== null && !pageNumber(page)) throw new ApiError(400, "Invalid page number");
      if (!await reference(db, item)) throw new ApiError(404, "Reference not found");
      const query = rows().where({item, attachment, deleted: false}).orderBy("id").limit(101);
      if (page !== null) query.where({page});
      if (after) query.where("id", ">", uuid(after));
      const result = await query;
      return {annotations: result.slice(0, 100).map(view), next: result.length > 100 ? result[99].id : null};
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
        if (existing?.deleted || (existing?.revision ?? 0) !== baseRevision) {
          throw new ApiError(409, "Annotation revision conflict", existing && !existing.deleted ? {current: view(existing)} : undefined);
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
          const files = JSON.parse(source.payload).attachments;
          if (!Array.isArray(files) || !files.some(file => file?.sha256 === attachment)) {
            throw new ApiError(404, "Attachment version is not linked to this reference");
          }
          await ensureFile(attachment);
        }
        const record = {revision, payload: JSON.stringify(data)};
        if (existing) await query.update(record);
        else await tx("metis_annotations").insert({library, id, item, attachment, page, ...record});
        return {kind: "annotation", id, item, attachment, page, revision};
      }, {journal: () => ["annotations", id]});
    }
  };
}
