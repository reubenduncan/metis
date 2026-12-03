import {ApiError, uuid} from "./errors.mjs";
import {libraryChange} from "./changes.mjs";

const digest = /^[a-f0-9]{64}$/;
const coordinate = value => Number.isFinite(value) && Math.abs(value) < 10_000_000;
const pageNumber = value => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;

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

export function annotations(db, library) {
  const rows = () => db("metis_annotations").where({library});
  const reference = (tx, item) => tx("metis_items").where({library, id: item}).first("payload", "trashed");
  return {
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
