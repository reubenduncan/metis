import {configuredResearchConcurrency, queuePdfIndex, refreshPdfIndexOnUpload, researchJobs} from "./jobs.mjs";
import {researchWebhooks} from "./webhooks.mjs";
import {commitAttachment} from "./attachment-repairs.mjs";
import * as Y from "yjs";
import {database, databasePoolStats} from "./database.mjs";
import {isDeepStrictEqual} from "node:util";
import {randomUUID} from "node:crypto";
import {annotations, annotationsToInsert, exportPackageAnnotations, insertMissingAnnotations, movedAnnotationDigests} from "./annotations.mjs";
import {libraryChange, priorLibraryChange, readChangePage, readWriteReceipt} from "./changes.mjs";
import {collections} from "./collections.mjs";
import {listTags, tagDigest, tagRows} from "./tags.mjs";
import {captureMetadata, findCaptureMatch, findCapturePdfMatch} from "./capture.mjs";
import {mergeCatalogueEvidence} from "./discovery-evidence.mjs";
import {citationLinks, findIndependentReference, findReferenceByIdentifiers, findReferenceBySharedPdf} from "./citation-links.mjs";
import {addAliasIdentifiers, addReferenceAliases, aliasTable, currentAliasIdentifiers, exportedAliasIdentifiers,
  referenceAliases, referenceTransferHistory} from "./reference-aliases.mjs";
import {indexItem, normalizedDoi, uuidFromText} from "./identifiers.mjs";
import {libraryRow, lockWritableLibrary, recordMoveChanges} from "./fence.mjs";
import {activePdfFile, activePdfReferences, managedPdfDigests, searchPdfs, updatePdfLinks} from "./pdf-search.mjs";
import {filterReferences, indexReference, referenceSearchTimeout} from "./reference-search.mjs";
import {databaseNotifications} from "./notifications.mjs";
import {bibliographyBatchBytes, bibliographyBatchSize, bibliographyRecord} from "../citations/bibliography.mjs";
import {referenceIdentifiers} from "../citations/reference-identifiers.mjs";
import {arxivIdentifier, arxivReference, mergeArxivVersions} from "../citations/arxiv-identifier.mjs";
import {arxivRequestGate} from "./arxiv-requests.mjs";
import {crossrefRequestGate} from "./crossref-requests.mjs";
import {attachmentDigest} from "./blobs.mjs";

import {ApiError, isUuid, uuid} from "./errors.mjs";
import {duplicatePath, duplicateReview, duplicateTargets} from "./duplicates.mjs";
import {referencePresence} from "./presence.mjs";
import {exportedZoteroLinks, indexZoteroLinks, mergeZoteroLinks, preserveDetachedZoteroLinks, resolveZoteroLink} from "./zotero-links.mjs";
import {activeCredentialRows, actorsWithAccess, assertEditor, memberAccessKey, memberships} from "./members.mjs";
export {ApiError, uuid} from "./errors.mjs";

const MAX_NOTE_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const bibliographyPageSize = 50;

function pmcPdfCommand(id, {doi, versionedId, checksum}) { return ["pmc-pdf", uuid(id), doi, versionedId, checksum]; }
const arxivPdfCommand = (id, {versionedId, licenseUrl}) => ["arxiv-pdf", uuid(id), versionedId, licenseUrl];
const referencePackageCommand = digest => ["reference-package", digest];

function mergeNoteState(row, update) {
  const merged = row ? Y.mergeUpdates([Buffer.from(row.snapshot, "base64"), update]) : update;
  if (merged.length > MAX_NOTE_SNAPSHOT_BYTES) throw new ApiError(413, "Note exceeds snapshot limit");
  const snapshot = Buffer.from(merged).toString("base64");
  return snapshot === row?.snapshot ? row : {revision: (row?.revision ?? 0) + 1, snapshot};
}

function bibliographyId(id, data) {
  const supplied = typeof id === "string" ? id.toLowerCase() : id;
  if (isUuid(supplied)) return supplied;
  // Keep repeated imports independent of the source catalogue's local IDs.
  return uuidFromText("metis:csl-json:v1", JSON.stringify(data));
}

export async function openLibrary(connection, libraryId) {
  uuid(libraryId);
  const researchConcurrency = configuredResearchConcurrency();
  const db = database(connection);
  try {
    await db.migrate.latest();
    await db("metis_libraries").insert({id: libraryId}).onConflict("id").ignore();
  } catch (error) {
    await db.destroy();
    throw error;
  }
  const signals = databaseNotifications(db, connection);
  const store = libraryStore(db, libraryId, {signals, researchConcurrency, async close() {
    await signals?.close();
    await db.destroy();
  }});
  return {...store, arxivRequestSlot: arxivRequestGate(db, "metis_arxiv_requests"),
    crossrefRequestSlot: crossrefRequestGate(db, "metis_crossref_requests"), poolStats: () => [databasePoolStats(db, "library")]};
}

export function libraryStore(db, library, {close = async () => {}, signals, researchConcurrency, authenticateMember} = {}) {
  uuid(library);
  async function readNotes(ids) {
    const rows = await db("metis_notes").where({library}).whereIn("id", ids.map(uuid))
      .select("id", "revision", "snapshot");
    const result = new Map(ids.map(id => [id, {revision: 0, snapshot: "AAA="}]));
    for (const {id, revision, snapshot} of rows) result.set(id, {revision, snapshot});
    return result;
  }
  function saveNoteState(trx, id, previous, state) {
    const row = {revision: state.revision, snapshot: state.snapshot};
    return previous ? trx("metis_notes").where({library, id}).update(row)
      : trx("metis_notes").insert({library, id, ...row});
  }
  async function readNoteAccess(connection, notes, actors, role) {
    if (!actors.length) return {notes: await notes, active: []};
    const members = activeCredentialRows(connection, library, actors, role)
      .select(connection.raw("'member' as kind, null as revision, null as snapshot, null as write_fence"));
    // Both halves see the same statement snapshot, and no note payload is
    // repeated for each credential.
    const rows = await connection.unionAll([notes, members]);
    return {notes: rows.filter(row => row.kind === "note"),
      active: actorsWithAccess(actors, rows.filter(row => row.kind === "member"))};
  }
  async function noteFeed(knownRevisions, actors) {
    const ids = [...knownRevisions.keys()].map(uuid);
    const known = [...knownRevisions].filter(([, revision]) => Number.isSafeInteger(revision));
    const snapshotColumn = known.length ? db.raw(
      "case when (n.id, n.revision) in (" + known.map(() => "(?, ?)").join(", ") + ") then null else n.snapshot end as snapshot",
      known.flat()
    ) : "n.snapshot";
    const selection = db("metis_libraries as l").where("l.id", library)
      .leftJoin("metis_notes as n", function () { this.on("n.library", "l.id").onIn("n.id", ids); })
      .select("n.id", db.raw("null as digest, 'note' as kind"), "n.revision", snapshotColumn, "l.write_fence");
    const {notes, active} = await readNoteAccess(db, selection, actors);
    const states = new Map();
    for (const [id, revision] of knownRevisions) {
      if (revision !== 0) states.set(id, {revision: 0, snapshot: "AAA="});
    }
    for (const {id, revision, snapshot} of notes) {
      if (id && snapshot === null) states.delete(id);
      else if (id) states.set(id, {revision, snapshot});
    }
    return {writable: notes[0]?.write_fence === null, states, active: new Set(active.map(memberAccessKey))};
  }
  async function mergeNoteBatch(id, updates) {
    uuid(id);
    const edits = updates.map(({actor, update}) => {
      if (!Buffer.isBuffer(update) || !update.length || update.length > 256 * 1024) {
        return {error: new ApiError(400, "Invalid note update size")};
      }
      // Decode before taking the database lock. mergeUpdates retains offline
      // operations whose dependencies have not arrived yet.
      try { Y.decodeUpdate(update); }
      catch { return {error: new ApiError(400, "Invalid Yjs update")}; }
      return {actor, update};
    });
    if (edits.every(edit => edit.error)) return edits;
    return db.transaction(async trx => {
      const clock = await lockWritableLibrary(trx, library);
      const actors = edits.map(edit => edit.actor).filter(actor => actor && actor.role !== "owner");
      // Authorize and load the note after taking the library write lock, so a
      // queued write sees revocations committed by the previous lock holder.
      const {notes: [previous], active} = await readNoteAccess(trx, trx("metis_notes").where({library, id})
        .select("id", trx.raw("null as digest, 'note' as kind"), "revision", "snapshot", trx.raw("null as write_fence")), actors, "editor");
      const allowed = new Set(active);
      let state = previous;
      const results = edits.map(({actor, update, error}) => {
        if (error) return {error};
        if (actor && actor.role !== "owner" && !allowed.has(actor)) {
          return {error: new ApiError(403, "Write access has ended")};
        }
        try { state = mergeNoteState(state, update); }
        catch (error) {
          if (!(error instanceof ApiError)) throw error;
          return {error};
        }
        return {revision: state.revision};
      });
      if (state !== previous) {
        await saveNoteState(trx, id, previous, state);
        await recordMoveChanges(trx, library, clock, ["notes", id]);
      }
      return results;
    });
  }
  function fieldState(existing) {
    // Older rows have no field history. Their revision is our merge floor.
    return existing?.field_revisions ? JSON.parse(existing.field_revisions) : {floor: existing?.revision ?? 0, fields: {}};
  }
  async function seedImportedNote(trx, id, item, recordChanged) {
    const source = item.zotero;
    if (item.type !== "document" || source?.type !== "note" || !Array.isArray(source.notes)) return;
    const original = source.notes.find(note => note?.id === id && note.key === source.key);
    if (typeof original?.text !== "string" || !original.text ||
        await trx("metis_notes").where({library, id}).first("id")) return;

    const doc = new Y.Doc();
    try {
      doc.getText("body").insert(0, original.text);
      const update = Y.encodeStateAsUpdate(doc);
      if (update.length > MAX_NOTE_SNAPSHOT_BYTES) throw new ApiError(413, "Note exceeds snapshot limit");
      const snapshot = Buffer.from(update).toString("base64");
      await trx("metis_notes").insert({library, id, revision: 1, snapshot});
      recordChanged("notes", id);
    } finally {
      doc.destroy();
    }
  }
  async function saveItem(trx, id, existing, previous, next, state, recordChanged) {
    preserveDetachedZoteroLinks(previous, next);
    const tagsChanged = !isDeepStrictEqual(previous.tags, next.tags);
    const tags = tagsChanged && next.tags !== undefined ? tagRows(library, id, next.tags, {strict: true}) : [];
    if (tagsChanged && next.tags !== undefined) next.tags = tags.map(({label}) => label);
    const revision = (existing?.revision ?? 0) + 1;
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      if (Object.hasOwn(previous, key) !== Object.hasOwn(next, key) || !isDeepStrictEqual(previous[key], next[key])) {
        Object.defineProperty(state.fields, key, {value: revision, enumerable: true, configurable: true, writable: true});
      }
    }
    const record = {revision, title: next.title, payload: JSON.stringify(next), field_revisions: JSON.stringify(state)};
    if (existing) await trx("metis_items").where({library, id}).update(record);
    else {
      await trx("metis_items").insert({library, id, ...record});
      await seedImportedNote(trx, id, next, recordChanged);
    }
    await indexItem(trx, library, id, next, {previous: existing ? previous : undefined});
    await indexReference(trx, library, id, next, {previous: existing ? previous : undefined});
    await indexZoteroLinks(trx, library, id, next, {previous: existing ? previous : undefined});
    if (tagsChanged) {
      if (existing) await trx("metis_item_tags").where({library, item: id}).delete();
      if (tags.length) await trx("metis_item_tags").insert(tags);
    }
    if (!isDeepStrictEqual(previous.attachments, next.attachments)) {
      await updatePdfLinks(trx, library, id, next, previous);
      const before = managedPdfDigests(previous);
      const newPdfs = [...managedPdfDigests(next)].filter(sha256 => !before.has(sha256));
      const jobs = await queuePdfIndex(trx, library, newPdfs.map(sha256 => ({itemId: id, sha256, revision, title: next.title})));
      for (const job of jobs) recordChanged("jobs", job);
    }
    return revision;
  }
  async function captureReceipt(connection, requestId, actor) {
    uuid(requestId);
    const row = await connection("metis_changes").where({library, request_id: requestId, actor: actor.id}).first("result");
    const receipt = row && JSON.parse(row.result);
    if (typeof receipt?.created !== "boolean") throw new ApiError(404, "Capture receipt not found");
    return receipt;
  }
  async function publishPdf(tx, sha256, publish, recordChanged) {
    const added = await commitAttachment(tx, library, sha256, publish);
    recordChanged("blobs", sha256);
    if (added) {
      const requeued = await refreshPdfIndexOnUpload(tx, library, sha256);
      if (requeued) recordChanged("jobs", requeued);
    }
  }
  async function archiveDuplicate(tx, id, target, baseRevision) {
    // Only an active copy can be archived, which keeps the redirect graph acyclic.
    const revision = baseRevision + 1;
    await tx("metis_items").where({library, id}).update({trashed: true, duplicate_of: target, revision});
    return {id, revision, trashed: true, duplicateOf: target};
  }
  async function confirmCapturePdfMatch(tx, existing, data, file, publish, recordChanged) {
    const {id, revision} = existing;
    const retained = await findCapturePdfMatch(tx, library, data, file.sha256);
    if (!retained) return;
    // Notes, collection assignments and reviewed redirects can change without a metadata revision.
    if (await tx("metis_notes").where({library, id}).first("id") ||
        await tx("metis_collection_items").where({library, item: id}).first("id") ||
        await tx(aliasTable).where({library, item: id}).first("id") ||
        await tx("metis_items").where({library, duplicate_of: id}).first("id")) return;

    await publishPdf(tx, file.sha256, publish, recordChanged);
    const archived = await archiveDuplicate(tx, id, retained.id, revision);
    return {...archived, retainedRevision: retained.revision, sha256: file.sha256, attached: false};
  }
  async function appendPdf(tx, requestedId, file, publish, recordChanged, {source, capture} = {}) {
    const item = id => tx("metis_items").where({library, id}).first();
    let existing = await item(requestedId);
    if (source === "browser-capture" && existing?.duplicate_of) {
      const retained = (await duplicateTargets(tx, library, [[requestedId, existing.duplicate_of]])).get(requestedId);
      if (retained) existing = await item(retained);
    }
    if (!existing) throw new ApiError(404, "Reference not found");
    if (existing.trashed) throw new ApiError(409, "Restore this reference from Trash before attaching files");
    const id = existing.id;
    const previous = JSON.parse(existing.payload);
    if (capture?.created && capture.revision === 1 && existing.revision === 1 && id === requestedId && !previous.catalogueEvidence) {
      const confirmation = await confirmCapturePdfMatch(tx, existing, previous, file, publish, recordChanged);
      if (confirmation) return confirmation;
    }
    if (file.pmc && normalizedDoi(previous.DOI) !== file.pmc.doi) throw new ApiError(409, "The reference DOI changed. Look up PubMed Central versions again.");
    const arxiv = file.arxivVersions?.[0];
    const arxivId = arxiv && arxivIdentifier(arxiv.versionedId)?.id;
    if (arxiv && (!arxivId || arxivReference(previous)?.id !== arxivId)) {
      throw new ApiError(409, "The reference arXiv identifier changed. Look up its PDF again.");
    }
    const files = Array.isArray(previous.attachments) ? previous.attachments : [];
    await publishPdf(tx, file.sha256, publish, recordChanged);
    const duplicate = files.findIndex(entry => entry?.sha256 === file.sha256);
    if (duplicate !== -1) {
      const prior = files[duplicate];
      let revision = existing.revision;
      const versions = arxiv && mergeArxivVersions(prior.arxivVersions, file.arxivVersions);
      const newType = !managedPdfDigests(previous).has(file.sha256);
      if (newType || (versions && versions !== prior.arxivVersions)) {
        const updated = {...prior, ...(newType && {contentType: "application/pdf"}), ...(versions && {arxivVersions: versions})};
        const attachments = files.map((entry, index) => index === duplicate ? updated : entry);
        revision = await saveItem(tx, id, existing, previous, {...previous, attachments}, fieldState(existing), recordChanged);
      }
      return {id, revision, sha256: file.sha256, attached: false};
    }
    const next = {...previous, attachments: [...files, {...file, contentType: "application/pdf", ...(source && {source})}]};
    const revision = await saveItem(tx, id, existing, previous, next, fieldState(existing), recordChanged);
    return {id, revision, sha256: file.sha256, attached: true};
  }

  async function packageTarget(connection, reference, previousIds, verifiedPdfs) {
    const ids = [reference.id, ...previousIds];
    const direct = new Map();
    for (let offset = 0; offset < ids.length; offset += 500) {
      const rows = await connection("metis_items").where({library}).whereIn("id", ids.slice(offset, offset + 500)).select("id", "duplicate_of");
      for (const row of rows) direct.set(row.id, row.duplicate_of);
    }
    const aliases = await referenceAliases(connection, library, ids.filter(id => !direct.has(id)));
    const duplicates = await duplicateTargets(connection, library, [...direct].filter(([, target]) => target));
    const targets = new Set([...direct.keys()].map(id => duplicates.get(id) ?? id).concat([...aliases.values()]));
    if (targets.size > 1) throw new ApiError(409, "The package refers to multiple saved references. Review the copies before importing it");
    let [id] = targets;
    let matchedBy = id && !direct.has(reference.id) ? "alias" : undefined;
    if (!id) {
      const match = await findIndependentReference(connection, library, reference);
      if (match.status === "ambiguous") throw new ApiError(409, "The package matches multiple references. Review duplicates before importing it");
      id = match.item?.id;
      matchedBy = match.matchedBy;
      if (!id) {
        const trashed = await findIndependentReference(connection, library, reference, {trashed: true});
        if (trashed.item || trashed.status === "ambiguous") {
          throw new ApiError(409, "Restore the matching reference from Trash before importing its files");
        }
        const sharedPdf = await findReferenceBySharedPdf(connection, library, reference, verifiedPdfs);
        if (sharedPdf?.status === "ambiguous") throw new ApiError(409, "The package matches multiple references. Review duplicates before importing it");
        id = sharedPdf?.item.id;
        matchedBy = sharedPdf?.matchedBy;
        if (!id && await findReferenceBySharedPdf(connection, library, reference, verifiedPdfs, {trashed: true})) {
          throw new ApiError(409, "Restore the matching reference from Trash before importing its files");
        }
      }
    }
    const existing = id && await connection("metis_items").where({library, id}).first();
    if (existing?.trashed) throw new ApiError(409, "Restore the reference from Trash before importing its files");
    const canonical = existing?.id ?? reference.id;
    const missingAliases = ids.filter(id => id !== canonical && !direct.has(id) && !aliases.has(id));
    return {existing, matchedBy, missingAliases, knownAliases: new Set([...aliases.keys(), ...missingAliases])};
  }

  function resolveReferenceLink(id, attachment = null, annotation = null, identifiers = {}) {
    uuid(id);
    const hints = referenceIdentifiers(identifiers);
    if (!hints) throw new ApiError(400, "The link contains invalid reference identifiers");
    if (attachment !== null) attachmentDigest(attachment);
    if (annotation !== null) {
      uuid(annotation);
      if (attachment === null) throw new ApiError(400, "An annotation link requires its PDF digest");
    }
    return db.transaction(async tx => {
      const rows = () => tx("metis_items").where({library});
      const hasPdf = row => row && managedPdfDigests(JSON.parse(row.payload)).has(attachment);
      async function referenceWithPdf(ids) {
        for (let offset = 0; offset < ids.length; offset += 500) {
          const batch = ids.slice(offset, offset + 500);
          const linked = tx("metis_pdf_links").where({library, sha256: attachment}).whereIn("item", batch).select("item");
          const candidates = await rows().whereIn("id", linked).select("id", "payload");
          const copies = new Set(candidates.filter(hasPdf).map(row => row.id));
          const found = batch.find(item => copies.has(item));
          if (found) return found;
        }
      }

      async function archivedReferenceWithPdf(retained) {
        const pageSize = 128;
        let after;
        for (;;) {
          // Start with the digest index so the query follows only duplicates that can hold the exact PDF.
          const query = tx("metis_pdf_links as file").where({"file.library": library, "file.sha256": attachment, "items.trashed": true})
            .join("metis_items as items", join => join.on("items.library", "file.library").on("items.id", "file.item"))
            .whereNotNull("items.duplicate_of").orderBy("file.item").limit(pageSize).select("file.item as id", "items.duplicate_of");
          if (after) query.where("file.item", ">", after);
          const copies = await query;
          if (!copies.length) return;
          const targets = await duplicateTargets(tx, library, copies.map(({id, duplicate_of: target}) => [id, target]));
          const matching = await referenceWithPdf(copies.filter(({id}) => targets.get(id) === retained).map(({id}) => id));
          if (matching || copies.length < pageSize) return matching;
          after = copies.at(-1).id;
        }
      }

      if (annotation !== null) {
        const mark = await tx("metis_annotations").where({library, id: annotation, attachment, deleted: false}).first("item", "page");
        if (!mark) throw new ApiError(404, "The linked annotation is unavailable in this library");
        const owner = await rows().where({id: mark.item}).first("duplicate_of", "payload");
        if (!owner) throw new ApiError(404, "The linked annotation is unavailable in this library");
        const result = {id: mark.item, matchedBy: "annotation", attachmentAvailable: true, annotation: {id: annotation, page: mark.page}};
        if (hasPdf(owner)) return result;
        const path = owner.duplicate_of ? await duplicatePath(tx, library, mark.item, owner.duplicate_of) : [mark.item];
        const retained = path.at(-1);
        if (retained) {
          const successors = retained === mark.item ? [] : [retained, ...path.slice(1, -1)];
          const attachmentItem = await referenceWithPdf(successors);
          if (attachmentItem) return {...result, attachmentItem};

          const archivedItem = await archivedReferenceWithPdf(retained);
          if (archivedItem) return {...result, attachmentItem: archivedItem};
        }
        // The annotation identifies the reference and page. An active copy
        // with the same digest can supply the bytes even outside that record.
        const [attachmentItem] = await activePdfReferences(tx, library, attachment, 1);
        if (attachmentItem) return {...result, attachmentItem};
        throw new ApiError(409, "The PDF version linked to this annotation is unavailable");
      }
      let original = await rows().where({id}).first("id", "duplicate_of", "payload");
      const alias = !original && await tx(aliasTable).where({library, id}).first("item");
      if (alias) original = await rows().where({id: alias.item}).first("id", "duplicate_of", "payload");
      if (attachment && hasPdf(original)) return {id: original.id, matchedBy: alias ? "alias" : "id", attachmentAvailable: true};
      const path = original?.duplicate_of ? await duplicatePath(tx, library, original.id, original.duplicate_of) : [];
      const canonical = path.at(-1);
      const retained = canonical && await rows().where({id: canonical}).first("id", "payload");
      const direct = retained ?? original;
      const matchedBy = alias ? "alias" : retained ? "duplicate" : "id";
      if (direct && !attachment) return {id: direct.id, matchedBy};
      if (attachment && hasPdf(retained)) return {id: retained.id, matchedBy, attachmentAvailable: true};
      if (direct && attachment) {
        const archivedItem = await referenceWithPdf(path.slice(1, -1)) ?? await archivedReferenceWithPdf(direct.id);
        if (archivedItem) return {id: archivedItem, matchedBy: alias ? "alias" : "duplicate", attachmentAvailable: true};
      }
      const match = !direct && (hints.doi || hints.isbn || hints.urlDigest) && await findReferenceByIdentifiers(tx, library, hints);
      const identified = match?.item && {id: match.item.id, matchedBy: match.matchedBy};
      if (identified && !attachment) return identified;
      if (identified) {
        if (hasPdf(await rows().where({id: identified.id}).first("payload"))) return {...identified, attachmentAvailable: true};
        const archivedItem = await archivedReferenceWithPdf(identified.id);
        if (archivedItem) return {...identified, id: archivedItem, attachmentAvailable: true};
      }
      if (attachment) {
        const copies = await activePdfReferences(tx, library, attachment, 2);
        if (copies.length > 1) throw new ApiError(409, "This PDF version is attached to multiple references in this library");
        if (copies.length) return {id: copies[0], matchedBy: "attachment", attachmentAvailable: true};
      }
      if (direct) return {id: direct.id, matchedBy, attachmentAvailable: false};
      if (identified) return {...identified, attachmentAvailable: false};
      if (match?.status === "ambiguous") throw new ApiError(409, "The link matches multiple references in this library");
      throw new ApiError(404, "The linked reference is not in this library");
    }, {isolationLevel: "repeatable read"});
  }
  async function write(id, requestId, baseRevision, data, actor, mode = "put", removeFields = [], {approval, catalogue} = {}) {
    const patch = mode === "patch", capture = mode === "capture";
    uuid(id);
    uuid(requestId);
    if (!Number.isSafeInteger(baseRevision) || baseRevision < (patch ? 1 : 0) ||
        !data || typeof data !== "object" || Array.isArray(data)) {
      throw new ApiError(400, "Expected a base revision and bibliographic fields");
    }
    if (patch) {
      if (!Array.isArray(removeFields) || new Set(removeFields).size !== removeFields.length ||
          removeFields.some(field => typeof field !== "string" || !field.trim() ||
            ["id", "title", "type", "catalogueEvidence", "zoteroLinks"].includes(field) || Object.hasOwn(data, field))) {
        throw new ApiError(400, "Expected distinct optional fields to remove");
      }
      if ((!approval && !Object.keys(data).length && !removeFields.length) ||
          ["id", "catalogueEvidence", "zoteroLinks"].some(field => Object.hasOwn(data, field))) {
        throw new ApiError(400, "Expected one or more fields other than the item ID");
      }
    }
    if (!patch && data.id !== undefined && data.id !== id) throw new ApiError(400, "Item ID mismatch");
    const removed = new Set(patch ? [...removeFields].sort() : []);
    const command = approval ? ["approve-metadata", id, baseRevision, approval]
      : catalogue ? ["save-discovery", data, catalogue.evidence] : capture ? ["capture", data]
      : patch ? ["patch", id, baseRevision, data, ...(removed.size ? [[...removed]] : [])]
      : [id, baseRevision, JSON.stringify({...data, id})];
    return libraryChange(db, library, requestId, command, actor, async (trx, recordChanged) => {
      if (capture) {
        if (catalogue && Date.now() >= catalogue.expiresAt) throw new ApiError(410, "This discovery result expired. Reopen the research result or run the catalogue search again");
        const match = await findCaptureMatch(trx, library, data);
        if (match) {
          const result = {...match, created: false};
          if (!catalogue) return result;
          const existing = await trx("metis_items").where({library, id: result.id}).first();
          const previous = JSON.parse(existing.payload);
          const previousDoi = normalizedDoi(previous.DOI);
          if (previousDoi && previousDoi !== catalogue.evidence.doi) {
            throw new ApiError(409, "The retained reference has a different DOI. Review the copies before saving catalogue evidence");
          }
          const evidence = mergeCatalogueEvidence(previous.catalogueEvidence, catalogue.evidence);
          if (!isDeepStrictEqual(evidence, previous.catalogueEvidence)) {
            result.revision = await saveItem(trx, result.id, existing, previous, {...previous, catalogueEvidence: evidence},
              fieldState(existing), recordChanged);
          }
          return result;
        }
      }
      const existing = await trx("metis_items").where({library, id}).first();
      if (!existing && await trx(aliasTable).where({library, id}).first("id")) {
        throw new ApiError(409, "This ID belongs to a reference that was already transferred into this library");
      }
      if (existing?.trashed) throw new ApiError(409, "Restore this reference from Trash before editing it");
      const head = existing?.revision ?? 0;
      if (patch && !existing) throw new ApiError(404, "Item not found");
      if (baseRevision > head || (!patch && head !== baseRevision)) throw new ApiError(409, "Item revision conflict");

      let fields = data;
      if (approval) {
        const job = await researchJobs(trx, library).job(approval.jobId);
        const available = job.result?.metadataProposals ?? [];
        const approved = approval.findings.map(index => available.find(proposal => proposal.itemId === id && proposal.index === index));
        if (job.state !== "succeeded" || approved.some(proposal => !proposal)) {
          throw new ApiError(422, "Choose findings from a completed metadata job for this reference");
        }
        if (new Set(approved.map(proposal => proposal.field)).size !== approved.length) {
          throw new ApiError(400, "Choose only one proposal per field");
        }
        fields = Object.fromEntries(approved.map(({field, value}) => [field, value]));
      }
      const previous = existing ? JSON.parse(existing.payload) : {};
      const state = fieldState(existing);
      if (patch && baseRevision < head) {
        const conflicts = [...Object.keys(fields), ...removed].filter(key => {
          const changed = Object.hasOwn(state.fields, key) ? state.fields[key] : state.floor;
          return changed > baseRevision && !isDeepStrictEqual(
            Object.hasOwn(previous, key) ? previous[key] : undefined, removed.has(key) ? undefined : fields[key]);
        });
        if (conflicts.length) {
          throw new ApiError(409, "Some fields changed since editing began", {
            revision: head, fields: conflicts.map(field => ({
              field, remote: Object.hasOwn(previous, field) ? previous[field] : null,
              ...(removed.has(field) ? {proposed: null, remove: true} : {proposed: fields[field]})
            }))
          });
        }
      }
      const next = patch ? {...previous, ...fields, id} : {...fields, id};
      for (const field of removed) delete next[field];
      const evidence = catalogue?.evidence ?? previous.catalogueEvidence;
      if (evidence) next.catalogueEvidence = evidence;
      else delete next.catalogueEvidence;
      if (previous.zoteroLinks) next.zoteroLinks = previous.zoteroLinks;
      else delete next.zoteroLinks;
      if (typeof next.type !== "string" || !next.type.trim() ||
          typeof next.title !== "string" || !next.title.trim()) {
        throw new ApiError(400, "Expected bibliographic data with type and title");
      }
      const revision = await saveItem(trx, id, existing, previous, next, state, recordChanged);
      return {id, revision, ...(capture && {created: true}), ...(approval && {metadataApproval: approval})};
    }, {capture: capture && !catalogue});
  }
  return {
    annotations: annotations(db, library),
    citationLinks: sources => citationLinks(db, library, sources),
    collections: collections(db, library),
    duplicates: duplicateReview(db, library),
    presence: referencePresence(db, library),
    tags: after => listTags(db, library, after),
    searchPdfs: (query, options) => searchPdfs(db, library, query, options),
    async checkCapture(receiptId, actor) { return (await captureReceipt(db, receiptId, actor)).id; },
    importPdf(id, requestId, file, actor, publish) {
      uuid(id);
      return libraryChange(db, library, requestId, ["import-pdf", id, file.sha256, file.name], actor, async (tx, recordChanged) => {
        if (await tx("metis_items").where({library, id}).first("id") || await tx(aliasTable).where({library, id}).first("id")) {
          throw new ApiError(409, "This reference ID is already in use");
        }
        await publishPdf(tx, file.sha256, publish, recordChanged);
        const data = {id, type: "document", title: file.name.replace(/\.pdf$/i, ""),
          attachments: [{...file, contentType: "application/pdf"}]};
        const revision = await saveItem(tx, id, null, {}, data, fieldState(null), recordChanged);
        return {id, revision, sha256: file.sha256, attached: true};
      });
    },
    attachPdf(id, requestId, file, actor, publish) {
      uuid(id);
      return libraryChange(db, library, requestId, ["attach-pdf", id, file.sha256, file.name], actor,
        (tx, recordChanged) => appendPdf(tx, id, file, publish, recordChanged));
    },
    priorPmcPdf(id, requestId, selection) {
      return priorLibraryChange(db, library, requestId, pmcPdfCommand(id, selection));
    },
    attachPmcPdf(id, requestId, selection, file, actor, publish) {
      return libraryChange(db, library, requestId, pmcPdfCommand(id, selection), actor,
        (tx, recordChanged) => appendPdf(tx, id, file, publish, recordChanged, {source: "pubmed-central"}));
    },
    priorArxivPdf(id, requestId, selection) {
      return priorLibraryChange(db, library, requestId, arxivPdfCommand(id, selection));
    },
    attachArxivPdf(id, requestId, selection, file, actor, publish) {
      return libraryChange(db, library, requestId, arxivPdfCommand(id, selection), actor,
        (tx, recordChanged) => appendPdf(tx, id, file, publish, recordChanged, {source: "arxiv"}));
    },
    async attachCapturedPdf(receiptId, requestId, file, actor, publish) {
      const result = await libraryChange(db, library, requestId,
        ["capture-pdf", receiptId, file.sha256, file.name], actor, async (tx, recordChanged) => {
          const capture = await captureReceipt(tx, receiptId, actor);
          return appendPdf(tx, capture.id, file, publish, recordChanged, {source: "browser-capture", capture});
        }, {capture: true});
      if (!result.retainedRevision) return result;
      // Change feeds report the archived copy. The upload response describes the reference holding the PDF.
      return {id: result.id, revision: result.retainedRevision, cursor: result.cursor, sha256: result.sha256,
        attached: result.attached, attachmentItem: result.duplicateOf};
    },
    async queuePdfBackfill(after, actor) {
      if (after != null) uuid(after);
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        await assertEditor(tx, library, actor);
        const query = tx("metis_items").where({library}).orderBy("id").limit(26);
        if (after) query.where("id", ">", after);
        const rows = await query.select("id", "revision", "payload");
        const items = rows.slice(0, 25);
        const sources = [];
        for (const {id, revision, payload} of items) {
          const data = JSON.parse(payload);
          for (const sha256 of managedPdfDigests(data)) {
            sources.push({itemId: id, sha256, revision, title: data.title});
          }
        }
        const jobs = await queuePdfIndex(tx, library, sources);
        if (jobs.length) await recordMoveChanges(tx, library, clock, ...jobs.map(job => ["jobs", job]));
        return {jobs, next: rows.length > 25 ? items.at(-1).id : null};
      });
    },
    members: memberships(db, library, authenticateMember),
    jobs: researchJobs(db, library, researchConcurrency),
    webhooks: researchWebhooks(db, library),
    close,
    observe: signals ? receive => signals.subscribe(library, receive) : undefined,
    ready: async () => Boolean(await db("metis_libraries").where({id: library}).first("id")),
    writable: async () => (await libraryRow(db, library).first("write_fence"))?.write_fence === null,
    async publishBlob(actor, publish, digest) {
      return db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        await assertEditor(tx, library, actor);
        const result = digest ? await commitAttachment(tx, library, digest, publish) : await publish();
        if (digest) {
          const job = result === true && await refreshPdfIndexOnUpload(tx, library, digest);
          const records = [["blobs", digest]];
          if (job) records.push(["jobs", job]);
          await recordMoveChanges(tx, library, clock, ...records);
        }
        return result;
      });
    },
    notes: readNotes,
    noteFeed,
    async note(id) { return (await readNotes([id])).get(id); },
    mergeNoteBatch,
    async mergeNote(id, update, actor) {
      const [{revision, error}] = await mergeNoteBatch(id, [{update, actor}]);
      if (error) throw error;
      return revision;
    },
    appendNote(id, requestId, text, actor) {
      uuid(id);
      if (typeof text !== "string" || !text.trim()) throw new ApiError(400, "Expected text to append");
      if (Buffer.byteLength(text) > 65_536) throw new ApiError(413, "Text exceeds the note append limit");
      return libraryChange(db, library, requestId, ["note-append", id, text], actor, async trx => {
        const item = await trx("metis_items").where({library, id}).first("trashed");
        if (!item) throw new ApiError(404, "Reference not found");
        if (item.trashed) throw new ApiError(409, "Restore this reference from Trash before appending to its note");
        const row = await trx("metis_notes").where({library, id}).first();
        const doc = new Y.Doc();
        try {
          if (row) Y.applyUpdate(doc, Buffer.from(row.snapshot, "base64"));
          const before = Y.encodeStateVector(doc), body = doc.getText("body");
          body.insert(body.length, text);
          const state = mergeNoteState(row, Y.encodeStateAsUpdate(doc, before));
          if (state !== row) await saveNoteState(trx, id, row, state);
          return {kind: "note-append", id, revision: state.revision};
        } finally { doc.destroy(); }
      }, {journal: () => ["notes", id]});
    },
    async setTrash(id, requestId, {baseRevision, trashed}, actor) {
      uuid(id);
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 1 || typeof trashed !== "boolean") {
        throw new ApiError(400, "Expected a base revision and trash state");
      }
      return libraryChange(db, library, requestId, ["reference-trash", id, baseRevision, trashed], actor, async tx => {
        const rows = tx("metis_items").where({library, id});
        const item = await rows.clone().first("revision", "trashed", "duplicate_of");
        if (!item) throw new ApiError(404, "Reference not found");
        if (item.revision !== baseRevision) {
          throw new ApiError(409, "Reference revision conflict", {revision: item.revision, trashed: Boolean(item.trashed)});
        }
        const revision = item.revision + 1;
        const restoreDuplicate = item.duplicate_of && !trashed;
        await rows.update({trashed, revision, ...(restoreDuplicate && {duplicate_of: null})});
        return {id, revision, trashed, ...(restoreDuplicate && {duplicateOf: null})};
      });
    },
    async markDuplicate(id, requestId, {baseRevision, target, targetRevision}, actor) {
      uuid(id);
      uuid(target);
      if (id === target || !Number.isSafeInteger(baseRevision) || baseRevision < 1 ||
          !Number.isSafeInteger(targetRevision) || targetRevision < 1) {
        throw new ApiError(400, "Choose two distinct references and their current revisions");
      }
      return libraryChange(db, library, requestId, ["mark-duplicate", id, baseRevision, target, targetRevision], actor, async tx => {
        const rows = await tx("metis_items").where({library}).whereIn("id", [id, target]).select("id", "revision", "trashed");
        const archived = rows.find(row => row.id === id), retained = rows.find(row => row.id === target);
        if (!archived || !retained) throw new ApiError(404, "Reference not found");
        if (archived.trashed || retained.trashed || archived.revision !== baseRevision || retained.revision !== targetRevision) {
          throw new ApiError(409, "The references changed. Review the current copies before archiving a duplicate");
        }
        return archiveDuplicate(tx, id, target, baseRevision);
      });
    },
    async list(after, search, {collection, tag, mode = "title", view = "active"} = {}) {
      if (mode !== "title" && mode !== "metadata") throw new ApiError(400, "Unknown reference search mode");
      if (view !== "active" && view !== "trash") throw new ApiError(400, "Unknown reference view");
      const query = db("metis_items").where({library, trashed: view === "trash"}).orderBy("id").limit(51);
      if (after) query.where("id", ">", uuid(after));
      if (collection) query.whereIn("id", db("metis_collection_items").where({library, collection: uuid(collection)}).select("item"));
      if (tag?.trim()) query.whereIn("id", db("metis_item_tags").where({library, digest: tagDigest(tag)}).select("item"));
      if (search.length > 500) throw new ApiError(400, "Search text is too long");
      if (search.trim() && mode === "metadata") {
        await filterReferences(db, library, query, search, after);
        query.timeout(referenceSearchTimeout, {cancel: true});
      } else if (search && mode === "title") {
        const literal = search.replace(/[!%_]/g, char => "!" + char);
        query.whereRaw("lower(title) like lower(?) escape '!'", ["%" + literal + "%"]);
      }
      const rows = await query.select("id", "revision", "title", "duplicate_of");
      const items = rows.slice(0, 50).map(({duplicate_of: duplicateOf, ...item}) => ({...item, ...(duplicateOf && {duplicateOf})}));
      return {items, next: rows.length > 50 ? items.at(-1).id : null};
    },
    async get(id) {
      const row = await db("metis_items").where({library, id: uuid(id)}).first();
      if (!row) throw new ApiError(404, "Item not found");
      const canonical = row.duplicate_of && (await duplicateTargets(db, library, [[id, row.duplicate_of]])).get(id);
      return {id, revision: row.revision, data: JSON.parse(row.payload), ...(row.trashed && {trashed: true}),
        ...(canonical && {duplicateOf: canonical})};
    },
    resolveReferenceLink,
    zoteroLink: value => resolveZoteroLink(db, library, value),
    async bibliography(after) {
      const query = db("metis_items").where({library, trashed: false}).orderBy("id").limit(bibliographyPageSize + 1);
      if (after != null) query.where("id", ">", uuid(after));
      const rows = await query.select("id", "payload");
      const page = rows.slice(0, bibliographyPageSize);
      const items = [];
      for (const {id, payload} of page) {
        const data = JSON.parse(payload);
        if (data.zotero?.type === "note") continue;
        items.push(bibliographyRecord({...data, id}, {forExport: true}));
      }
      return {items, next: rows.length > bibliographyPageSize ? page.at(-1).id : null};
    },
    async importBibliography(input, requestId, actor) {
      if (!Array.isArray(input) || !input.length || input.length > bibliographyBatchSize) {
        throw new ApiError(400, "Expected 1 to " + bibliographyBatchSize + " CSL JSON references");
      }
      const records = input.map((item, index) => {
        try {
          const {id, ...data} = bibliographyRecord(item);
          return {...data, id: bibliographyId(id, data)};
        } catch (error) {
          throw new ApiError(422, "Reference " + (index + 1) + " is invalid. " + error.message);
        }
      });
      return libraryChange(db, library, requestId, ["bibliography-import", records], actor, async (tx, recordChanged) => {
        const ids = records.map(item => item.id);
        const rows = await tx("metis_items").where({library}).whereIn("id", ids).select("id", "trashed");
        const states = new Map(rows.map(({id, trashed}) => [id, trashed ? "trashed" : "present"]));
        const aliases = await referenceAliases(tx, library, [...new Set(ids)].filter(id => !states.has(id)));
        if (aliases.size) {
          const targets = await tx("metis_items").where({library}).whereIn("id", [...new Set(aliases.values())]).select("id", "trashed");
          for (const {id, trashed} of targets) states.set(id, trashed ? "trashed" : "present");
        }
        const items = [];
        for (const data of records) {
          const id = aliases.get(data.id) ?? data.id;
          let status = states.get(id);
          if (!status) {
            await saveItem(tx, id, null, {}, data, fieldState(null), recordChanged);
            recordChanged("items", id);
            states.set(id, "present");
            status = "imported";
          }
          items.push({id, status});
        }
        return {kind: "bibliography-import", items};
      }, {journal: null});
    },
    priorReferencePackage(requestId, digest) {
      return priorLibraryChange(db, library, requestId, referencePackageCommand(digest));
    },
    referencePackageContents(id, {includeAnnotations, includeArchivedPdfs, fileLimit}) {
      uuid(id);
      return db.transaction(async tx => {
        const items = () => tx("metis_items").where({library});
        const current = await items().where({id}).first("payload", "trashed");
        if (!current) throw new ApiError(404, "Item not found");
        if (current.trashed) throw new ApiError(409, "Restore the reference from Trash before exporting it");
        const data = JSON.parse(current.payload);
        const {aliases, archived} = await referenceTransferHistory(tx, library, id);
        const aliasIdentifiers = await exportedAliasIdentifiers(tx, library, aliases, archived);
        const files = new Map(), pdfs = new Set(), annotationItems = [];
        function addFile(file) {
          files.set(file.sha256, file);
          if (files.size > fileLimit) throw new ApiError(413, `A reference package supports up to ${fileLimit} managed files`);
        }
        function collect(item, source, pdfOnly) {
          const linkedPdfs = managedPdfDigests(source);
          if (includeAnnotations) annotationItems.push(item);
          if (includeAnnotations || includeArchivedPdfs) for (const digest of linkedPdfs) pdfs.add(digest);
          for (const file of Array.isArray(source.attachments) ? source.attachments : []) {
            const digest = file?.sha256;
            if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || (pdfOnly && !linkedPdfs.has(digest)) || files.has(digest)) continue;
            addFile(file);
          }
        }
        collect(id, data, false);
        if (includeArchivedPdfs) {
          for (let offset = 0; offset < archived.length; offset += 64) {
            const rows = await items().where({trashed: true}).whereIn("id", archived.slice(offset, offset + 64))
              .orderBy("id").select("id", "payload");
            for (const row of rows) collect(row.id, JSON.parse(row.payload), true);
          }
        }
        let marks;
        if (includeAnnotations) {
          for await (const digest of movedAnnotationDigests(tx, library, annotationItems, pdfs)) {
            const file = await activePdfFile(tx, library, digest);
            if (!file) continue;
            if (!files.has(digest)) addFile(file);
            pdfs.add(digest);
          }
          marks = await exportPackageAnnotations(tx, library, id, annotationItems, pdfs, bibliographyBatchBytes);
        }
        const zoteroLinks = await exportedZoteroLinks(tx, library, [id, ...archived], files, marks);
        for (const link of zoteroLinks) if (link.attachment) pdfs.add(link.attachment);
        return {data, files, pdfs, aliases, aliasIdentifiers, zoteroLinks, annotations: marks};
      }, {isolationLevel: "repeatable read"});
    },
    referencePackageTarget(reference, aliases = [], marks = [], verifiedPdfs = new Set()) {
      return db.transaction(async tx => {
        const target = await packageTarget(tx, reference, aliases, verifiedPdfs);
        await annotationsToInsert(tx, library, marks, {verifyAnchors: true});
        return target;
      }, {isolationLevel: "repeatable read"});
    },
    importReferencePackage(requestId, digest, reference, files, actor, {annotations: marks, aliases = [], aliasIdentifiers = [],
      verifiedPdfs = [], zoteroLinks = []} = {}) {
      return libraryChange(db, library, requestId, referencePackageCommand(digest), actor, async (tx, recordChanged) => {
        const {existing, matchedBy, missingAliases, knownAliases} = await packageTarget(tx, reference, aliases, new Set(verifiedPdfs));
        const id = existing?.id ?? reference.id;
        const previous = existing ? JSON.parse(existing.payload) : {};
        const currentFiles = Array.isArray(previous.attachments) ? previous.attachments : [];
        const incoming = new Map(files.map(file => [file.sha256, file]));
        const incomingPdfs = new Set([...verifiedPdfs, ...(marks ?? []).map(mark => mark.attachment)]);
        const currentPdfs = incomingPdfs.size && managedPdfDigests(previous);
        let changed = false;
        const retained = currentFiles.map(file => {
          const imported = incoming.get(file?.sha256);
          if (!imported) return file;
          incoming.delete(imported.sha256);
          const versions = mergeArxivVersions(file.arxivVersions, imported.arxivVersions);
          const newType = incomingPdfs.has(file.sha256) && !currentPdfs.has(file.sha256);
          if (versions === file.arxivVersions && !newType) return file;
          changed = true;
          return {...file, ...(versions !== file.arxivVersions && {arxivVersions: versions}), ...(newType && {contentType: "application/pdf"})};
        });
        const added = [...incoming.values()];
        const next = existing ? {...previous} : {...reference};
        if (added.length || changed) next.attachments = [...retained, ...added];
        const evidence = reference.catalogueEvidence;
        if (evidence && (!previous.DOI || normalizedDoi(previous.DOI) === evidence.doi)) {
          next.catalogueEvidence = mergeCatalogueEvidence(previous.catalogueEvidence, evidence);
          changed ||= !isDeepStrictEqual(next.catalogueEvidence, previous.catalogueEvidence);
        }
        if (zoteroLinks.length) {
          next.zoteroLinks = mergeZoteroLinks(previous.zoteroLinks, zoteroLinks);
          changed ||= !isDeepStrictEqual(next.zoteroLinks, previous.zoteroLinks);
        }
        const revision = existing && !added.length && !changed ? existing.revision :
          await saveItem(tx, id, existing, previous, next, fieldState(existing), recordChanged);
        await addReferenceAliases(tx, library, id, missingAliases, recordChanged);
        await addAliasIdentifiers(tx, library, knownAliases, [...currentAliasIdentifiers(reference), ...aliasIdentifiers], recordChanged);
        const receipt = {id, revision, status: existing ? "present" : "imported", addedFiles: added.length, ...(matchedBy && {matchedBy})};
        if (!marks) return receipt;
        const addedAnnotations = await insertMissingAnnotations(tx, library, id, marks, recordChanged,
          {verifyAnchors: true, sourceItem: reference.id});
        return {...receipt, addedAnnotations, existingAnnotations: marks.length - addedAnnotations};
      });
    },
    async changeCursor() {
      const row = await db("metis_libraries").where({id: library}).first("cursor");
      return String(row.cursor);
    },
    async changes(after, audit = false) {
      return (await readChangePage(db, library, after, {audit})).changes;
    },
    receipt: (requestId, actor) => readWriteReceipt(db, library, requestId, actor),
    changeWindow: (after, through) => readChangePage(db, library, after, {through}),
    put: (id, requestId, baseRevision, data, actor) => write(id, requestId, baseRevision, data, actor),
    patch: (id, requestId, baseRevision, fields, actor, removeFields) => write(id, requestId, baseRevision, fields, actor, "patch", removeFields),
    approveMetadata(id, requestId, {baseRevision, jobId, findings}, actor) {
      uuid(jobId);
      if (!Array.isArray(findings) || !findings.length || findings.length > 64 || new Set(findings).size !== findings.length ||
          findings.some(index => !Number.isSafeInteger(index) || index < 0 || index >= 64)) {
        throw new ApiError(400, "Choose distinct metadata findings");
      }
      return write(id, requestId, baseRevision, {}, actor, "patch", [], {approval: {jobId, findings: [...findings].sort((a, b) => a - b)}});
    },
    capture: (requestId, data, actor) => write(randomUUID(), requestId, 0, captureMetadata(data), actor, "capture"),
    saveDiscovery: (requestId, catalogue, actor) => write(randomUUID(), requestId, 0, catalogue.data, actor, "capture", [], {catalogue})
  };
}
