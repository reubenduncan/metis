import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {readZoteroLink, zoteroGroup, zoteroKey} from "../citations/zotero-links.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {ApiError, isUuid} from "./errors.mjs";
import {managedPdfDigests} from "./pdf-search.mjs";

const table = "metis_zotero_links";
const sha256 = /^[a-f0-9]{64}$/;
const maxPackageLinks = 8192;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprintOf = ({kind, group, key, annotation}) => hash(["metis:zotero-link:v1", kind, group, key, annotation ?? ""]);
const bindingOf = ({fingerprint, attachment, annotation}) => hash([fingerprint, attachment ?? "", annotation ?? ""]);
const filesOf = data => Array.isArray(data.attachments) ? data.attachments : [];

function binding(value) {
  if (!sha256.test(value?.fingerprint ?? "") ||
      (value.attachment !== undefined && !sha256.test(value.attachment)) ||
      (value.annotation !== undefined && (!value.attachment || !isUuid(value.annotation)))) return null;
  return {fingerprint: value.fingerprint, ...(value.attachment && {attachment: value.attachment}),
    ...(value.annotation && {annotation: value.annotation})};
}

export function mergeZoteroLinks(previous, incoming) {
  const merged = new Map();
  for (const value of [...(Array.isArray(previous) ? previous : []), ...incoming]) {
    const link = binding(value);
    if (link) merged.set(bindingOf(link), link);
  }
  return [...merged.values()];
}

function importedLinks(data, pdfs) {
  const source = data.zotero;
  if (!isUuid(source?.origin) || !zoteroKey.test(source.key ?? "")) return [];
  const group = source.libraryType === "group" && zoteroGroup.test(source.groupId ?? "") ? String(source.groupId)
    : source.libraryType === "user" || (!source.libraryType && String(source.library) === "1") ? "" : null;
  if (group === null) return [];
  const links = [{fingerprint: fingerprintOf({kind: "select", group, key: source.key})}];
  for (const file of filesOf(data)) {
    if (!zoteroKey.test(file?.key ?? "")) continue;
    const key = file.key;
    links.push({fingerprint: fingerprintOf({kind: "select", group, key})});
    if (!pdfs.has(file.sha256)) continue;
    const attachment = file.sha256;
    links.push({fingerprint: fingerprintOf({kind: "pdf", group, key}), attachment});
    for (const mark of Array.isArray(file.annotations) ? file.annotations : []) {
      if (!zoteroKey.test(mark?.key ?? "") || !isUuid(mark.id)) continue;
      links.push({fingerprint: fingerprintOf({kind: "pdf", group, key, annotation: mark.key}), attachment, annotation: mark.id});
    }
  }
  return links;
}

export function preserveDetachedZoteroLinks(previous, next) {
  if (!previous.zotero || isDeepStrictEqual(previous.attachments, next.attachments)) return;
  const remaining = managedPdfDigests(next);
  const detached = new Set([...managedPdfDigests(previous)].filter(attachment => !remaining.has(attachment)));
  if (!detached.size) return;
  const links = importedLinks(previous, detached).filter(link => link.attachment);
  if (links.length) next.zoteroLinks = mergeZoteroLinks(next.zoteroLinks, links);
}

function referenceLinks(data, includeDetached = true) {
  if (!data.zotero && !data.zoteroLinks) return [];
  const pdfs = managedPdfDigests(data);
  const links = mergeZoteroLinks(data.zoteroLinks, importedLinks(data, pdfs));
  return includeDetached ? links : links.filter(link => !link.attachment || pdfs.has(link.attachment));
}

export async function indexZoteroLinks(tx, library, item, data, {previous, replace = false} = {}) {
  if (!replace && !data.zotero && !data.zoteroLinks && !previous?.zotero && !previous?.zoteroLinks) return;
  if (!replace && previous && ["zotero", "zoteroLinks", "attachments"].every(field => isDeepStrictEqual(previous[field], data[field]))) return;
  const links = referenceLinks(data);
  if (previous && !replace && isDeepStrictEqual(referenceLinks(previous), links)) return;
  if (previous || replace) await tx(table).where({library, item}).delete();
  await insertZoteroRows(tx, zoteroRows(library, item, links));
}

function zoteroRows(library, item, links) {
  return links.map(link => ({library, item, binding: bindingOf(link), fingerprint: link.fingerprint,
    attachment: link.attachment ?? null, annotation: link.annotation ?? null}));
}

async function insertZoteroRows(tx, rows) {
  for (let offset = 0; offset < rows.length; offset += 500) await tx(table).insert(rows.slice(offset, offset + 500));
}

export async function reindexZoteroBatch(tx, rows, includeDetached) {
  await tx(table).whereIn(["library", "item"], rows.map(row => [row.library, row.id])).delete();
  await insertZoteroRows(tx, rows.flatMap(row => zoteroRows(row.library, row.id, referenceLinks(JSON.parse(row.payload), includeDetached))));
}

function eligible(link, pdfs, marks) {
  return (!link.attachment || pdfs.has(link.attachment)) &&
    (!link.annotation || marks.get(link.annotation) === link.attachment);
}

export function packageZoteroLinks(value, pdfs, annotations = []) {
  if (value === undefined) return [];
  const marks = new Map(annotations.map(mark => [mark.id, mark.attachment]));
  if (!Array.isArray(value) || value.length > maxPackageLinks || value.some(raw => {
    const link = binding(raw);
    return !link || !eligible(link, pdfs, marks);
  })) throw new ApiError(422, "The package contains invalid Zotero links");
  return mergeZoteroLinks([], value);
}

export async function exportedZoteroLinks(tx, library, items, pdfs, annotations = []) {
  const marks = new Map(annotations.map(mark => [mark.id, mark.attachment]));
  const attachments = [...pdfs.keys()];
  const annotationIds = [...marks.keys()];
  const links = new Map();
  for (let offset = 0; offset < items.length; offset += 64) {
    const rows = await tx(table).where({library}).whereIn("item", items.slice(offset, offset + 64))
      .where(query => query.whereNull("attachment").orWhereIn("attachment", attachments))
      .where(query => query.whereNull("annotation").orWhereIn("annotation", annotationIds))
      .select("fingerprint", "attachment", "annotation").orderBy(["fingerprint", "binding", "item"]);
    for (const row of rows) {
      const link = {fingerprint: row.fingerprint, ...(row.attachment && {attachment: row.attachment}),
        ...(row.annotation && {annotation: row.annotation})};
      if (eligible(link, pdfs, marks)) links.set(bindingOf(link), link);
    }
    if (links.size > maxPackageLinks) throw new ApiError(413, "The reference package contains too many Zotero links");
  }
  return [...links.values()];
}

export async function resolveZoteroLink(db, library, value) {
  const link = readZoteroLink(value);
  if (!link) throw new ApiError(400, "Enter a Zotero item, PDF page or annotation link");
  const fingerprint = fingerprintOf(link);
  return db.transaction(async tx => {
    const rows = await tx(table + " as links").where({"links.library": library, "links.fingerprint": fingerprint})
      .join("metis_items as items", join => join.on("items.library", "links.library").on("items.id", "links.item"))
      .orderBy(["items.trashed", "links.item", "links.binding"]).limit(129)
      .select("links.item", "links.binding", "links.attachment", "links.annotation", "items.duplicate_of", "items.payload");
    const ambiguous = () => new ApiError(409, "This Zotero link matches multiple references or PDF versions in this library");
    if (rows.length > 128) throw ambiguous();
    const targets = await duplicateTargets(tx, library, rows.filter(row => row.duplicate_of).map(row => [row.item, row.duplicate_of]));
    const attached = new Map(), detached = new Map();
    for (const row of rows) {
      const data = JSON.parse(row.payload);
      if (!referenceLinks(data).some(saved => bindingOf(saved) === row.binding)) continue;
      const target = [targets.get(row.item) ?? row.item, row.attachment, row.annotation].join("/");
      const candidates = !row.attachment || managedPdfDigests(data).has(row.attachment) ? attached : detached;
      if (!candidates.has(target)) candidates.set(target, row);
    }
    const candidates = attached.size ? attached : detached;
    if (candidates.size > 1) throw ambiguous();
    const [match] = candidates.values();
    if (!match) throw new ApiError(404, "This Zotero reference, PDF or annotation is unavailable in this library");
    return {library, reference: match.item, ...(match.attachment && {attachment: match.attachment, page: link.page}),
      ...(match.annotation && {annotation: match.annotation})};
  }, {isolationLevel: "repeatable read"});
}
