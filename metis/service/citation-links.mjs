import {isUuid} from "./errors.mjs";
import {identifiers, referenceIdentifierMatches, referenceTypeValue, relatedReferenceTypes} from "./identifiers.mjs";
import {bookIsbns, compatibleIsbns, isbns} from "./isbns.mjs";
import {bibliographicSnapshot} from "../citations/manifest.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {aliasIdentifierTable, aliasTable, referenceAliases} from "./reference-aliases.mjs";

const key = ({kind, value, type}) => kind + ":" + value + (kind === "url" ? ":" + type : "");

function sourceIdentifiers(snapshot) {
  const [identifier] = identifiers(snapshot);
  const isbns = bookIsbns(snapshot).map(value => ({kind: "isbn", value}));
  if (identifier?.kind === "doi") return [{kind: "doi", value: identifier.digest}, ...isbns];
  if (isbns.length) return isbns;
  return identifier ? [{kind: "url", value: identifier.digest, type: snapshot.type}] : [];
}

async function readMatches(tx, library, sought, trashed = false) {
  const values = [...sought.values()];
  const dois = values.filter(entry => entry.kind === "doi").map(entry => entry.value);
  const urls = [...new Set(values.filter(entry => entry.kind === "url").map(entry => entry.value))];
  const isbns = values.filter(entry => entry.kind === "isbn").map(entry => entry.value);
  const indexed = new Map();
  const minimum = {item: tx.raw("cast(?? as char(36))", ["item"])};
  const eligible = () => tx("metis_items").where({library, trashed}).select("id");
  if (dois.length) {
    const rows = await tx("metis_item_identifiers").where({library, kind: "doi"})
      .whereIn("item", eligible()).whereIn("digest", dois).groupBy("kind", "digest")
      .select("kind", "digest as value").count({count: "*"}).min(minimum);
    for (const row of rows) indexed.set(key(row), row);
  }
  // Shared pages can identify several kinds of reference. Count only the requested type as a match.
  const itemType = referenceTypeValue(tx, "items.payload");
  for (let offset = 0; offset < urls.length; offset += 1000) {
    const rows = await tx("metis_item_identifiers as identifiers")
      .join("metis_items as items", join => join.on("items.library", "identifiers.library").on("items.id", "identifiers.item"))
      .where({"identifiers.library": library, "identifiers.kind": "url", "items.trashed": trashed})
      .whereIn("identifiers.digest", urls.slice(offset, offset + 1000)).groupBy("identifiers.digest", itemType)
      .select("identifiers.digest as value", {type: itemType}).count({count: "*"}).min(minimum);
    for (const {type, ...row} of rows) {
      if (type == null) continue;
      const match = {...row, kind: "url", type: type.toString()};
      if (sought.has(key(match))) indexed.set(key(match), match);
    }
  }
  for (let offset = 0; offset < isbns.length; offset += 1000) {
    const rows = await tx("metis_item_isbns").where({library}).whereIn("item", eligible())
      .whereIn("isbn", isbns.slice(offset, offset + 1000))
      .groupBy("isbn").select("isbn as value").count({count: "*"}).min(minimum);
    for (const row of rows) {
      const match = {...row, kind: "isbn"};
      indexed.set(key(match), match);
    }
  }
  return indexed;
}

async function readHistoricalMatches(tx, library, sought, {requireTransfer = false} = {}) {
  const indexed = new Map();
  const pageSize = 128;

  async function collect(query, kind, valueColumn, cursorColumn, matchedBy) {
    const page = query.orderBy([valueColumn, cursorColumn]).limit(pageSize).select({cursor: cursorColumn});
    let after;
    for (;;) {
      const next = page.clone();
      if (after) next.where(filter => filter.where(valueColumn, ">", after.value)
        .orWhere(same => same.where(valueColumn, after.value).where(cursorColumn, ">", after.cursor)));
      const copies = await next;
      const claims = copies.map(copy => ({...copy, claim: key({kind, value: copy.value, type: copy.type?.toString()})}))
        .filter(({claim}) => sought.has(claim));
      if (claims.length) {
        const targets = await duplicateTargets(tx, library, claims.map(({item, duplicate_of: target}) => [item, target]));
        const ids = [...new Set(targets.values())].filter(Boolean);
        const retained = tx("metis_items").where({library, trashed: false}).whereIn("id", ids).select("id");
        if (kind !== "doi") retained.select({type: referenceTypeValue(tx, "payload")});
        const active = new Map((await retained).map(row => [row.id, row]));
        for (const {item, value, claim, type} of claims) {
          const target = targets.get(item);
          const candidate = active.get(target);
          if (!candidate) continue;
          const requiredType = kind === "url" ? type?.toString() : "book";
          if (kind !== "doi" && candidate.type?.toString() !== requiredType) continue;
          const match = indexed.get(claim);
          if (!match) indexed.set(claim, {kind, value, item: target, count: 1, matchedBy});
          else if (match.item !== target) match.count = 2;
        }
      }
      if (copies.length < pageSize) break;
      after = copies.at(-1);
    }
  }

  for (const kind of ["doi", "isbn", "url"]) {
    const valueColumn = kind === "isbn" ? "keys.isbn" : "keys.digest";
    const table = kind === "isbn" ? "metis_item_isbns" : "metis_item_identifiers";
    const values = [...new Set([...sought.values()].filter(entry => entry.kind === kind).map(entry => entry.value))];
    for (let offset = 0; offset < values.length; offset += 1000) {
      const batch = values.slice(offset, offset + 1000);
      const archived = tx(table + " as keys").where("keys.library", library)
        .join("metis_items as copies", join => join.on("copies.library", "keys.library").on("copies.id", "keys.item"))
        .where("copies.trashed", true).whereNotNull("copies.duplicate_of")
        .whereIn(valueColumn, batch)
        .select({value: valueColumn}, "keys.item", "copies.duplicate_of");
      if (kind !== "isbn") archived.where("keys.kind", kind);
      if (kind === "url") archived.select({type: referenceTypeValue(tx, "copies.payload")});
      const transferred = tx(aliasIdentifierTable + " as keys").where({"keys.library": library, "keys.kind": kind})
        .join(aliasTable + " as aliases", join => join.on("aliases.library", "keys.library").on("aliases.id", "keys.reference_alias"))
        .whereIn("keys.fingerprint", batch)
        .select("keys.fingerprint as value", "keys.item_type as type", "aliases.id as item", "aliases.item as duplicate_of");
      if (requireTransfer) {
        const previous = indexed.size;
        await collect(transferred, kind, "keys.fingerprint", "keys.id", "alias");
        if (indexed.size === previous) continue;
      }
      await collect(archived, kind, valueColumn, "keys.item", "duplicate");
      if (!requireTransfer) await collect(transferred, kind, "keys.fingerprint", "keys.id", "alias");
    }
  }
  return indexed;
}

export async function findHistoricalIdentifierMatch(tx, library, {kind, digest, type}, {requireTransfer = false} = {}) {
  const entry = {kind, value: digest, type};
  const identifierKey = key(entry);
  const matches = await readHistoricalMatches(tx, library, new Map([[identifierKey, entry]]), {requireTransfer});
  return matches.get(identifierKey);
}

async function readSnapshots(tx, library, ids, project = bibliographicSnapshot) {
  const snapshots = new Map();
  // Item payloads can include long notes and import evidence. Keep only
  // the portable fields and bound the raw payloads buffered per query.
  for (let offset = 0; offset < ids.length; offset += 32) {
    const batch = ids.slice(offset, offset + 32);
    const rows = await tx("metis_items").where({library}).whereIn("id", batch).select("id", "payload", "duplicate_of");
    for (const {id, payload, duplicate_of: duplicateOf} of rows) {
      let item = null;
      try { item = project(JSON.parse(payload)); } catch {}
      snapshots.set(id, {item, duplicateOf});
    }
  }
  return snapshots;
}

export function citationLinks(db, library, sources) {
  return db.transaction(tx => resolveCitationLinks(tx, library, sources, {followArchived: true}), {isolationLevel: "repeatable read"});
}

export async function findReferenceByIdentifiers(tx, library, {doi, isbn, urlDigest, type}) {
  return findIndependentReference(tx, library, {DOI: doi, ISBN: isbn, type: type ?? "book"}, {urlDigest, followArchived: true});
}

export async function findIndependentReference(tx, library, reference, {urlDigest, trashed, followArchived} = {}) {
  const sources = new Map([[null, [reference]]]);
  const matches = await resolveCitationLinks(tx, library, sources, {
    project: ({id, type, DOI, ISBN}) => ({id, type, DOI, ISBN}),
    getIdentifiers: urlDigest ? ({type}) => [{kind: "url", value: urlDigest, type}] : sourceIdentifiers,
    trashed, followArchived
  });
  return matches.get(null);
}

export async function findReferenceBySharedPdf(tx, library, reference, verifiedPdfs, {trashed = false} = {}) {
  if (!verifiedPdfs.size) return;
  const identifiersInPackage = identifiers(reference);
  const url = identifiersInPackage.find(identifier => identifier.kind === "url");
  if (!url) return;
  const doi = identifiersInPackage.find(identifier => identifier.kind === "doi");
  const savedDoi = tx("metis_item_identifiers as doi").where({"doi.library": library, "doi.kind": "doi"})
    .whereColumn("doi.item", "items.id");
  const query = referenceIdentifierMatches(tx, library, url).where("items.trashed", trashed)
    .whereIn(referenceTypeValue(tx, "items.payload"), [reference.type, ...relatedReferenceTypes(reference.type)])
    .whereExists(tx("metis_pdf_links as file").where("file.library", library).whereColumn("file.item", "items.id")
      .whereIn("file.sha256", [...verifiedPdfs]));
  // A transport fallback can bridge a missing DOI in either library. Two
  // catalogued DOIs must agree through the ordinary bibliographic match.
  if (doi) query.whereNotExists(savedDoi);
  else query.whereExists(savedDoi);

  const incomingIsbns = isbns(reference.ISBN);
  const batchSize = 32;
  let after, match;
  for (;;) {
    const page = query.clone().orderBy("items.id").limit(batchSize).select("items.id", "items.payload");
    if (after) page.where("items.id", ">", after);
    const rows = await page;
    for (const {id, payload} of rows) {
      if (!compatibleIsbns(incomingIsbns, isbns(JSON.parse(payload).ISBN))) continue;
      if (match) return {status: "ambiguous"};
      match = {item: {id}, matchedBy: "attachment"};
    }
    if (rows.length < batchSize) break;
    after = rows.at(-1).id;
  }
  if (match && doi && !trashed) {
    const reviewed = await findHistoricalIdentifierMatch(tx, library, {...doi, type: reference.type});
    if (reviewed && (reviewed.count !== 1 || reviewed.item !== match.item.id)) return {status: "ambiguous"};
  }
  return match;
}

async function resolveCitationLinks(tx, library, sources, {project, getIdentifiers = sourceIdentifiers, trashed, followArchived} = {}) {
  const ids = [...sources.keys()].filter(isUuid);
  const exact = await readSnapshots(tx, library, ids, project);
  const aliases = await referenceAliases(tx, library, ids.filter(id => !exact.has(id)));
  const duplicates = [...exact].filter(([, row]) => row.duplicateOf).map(([id, row]) => [id, row.duplicateOf]);
  const redirects = duplicates.length ? await duplicateTargets(tx, library, duplicates) : new Map();
  const retainedIds = new Set([...redirects.values(), ...aliases.values()].filter(id => id && !exact.has(id)));
  const retained = await readSnapshots(tx, library, [...retainedIds], project);
  const claims = new Map(), sought = new Map();
  for (const [id, snapshots] of sources) {
    if (exact.has(id) || aliases.has(id)) continue;
    const entries = snapshots.map(getIdentifiers);
    claims.set(id, entries);
    for (const entry of entries.flat()) sought.set(key(entry), entry);
  }
  const indexed = await readMatches(tx, library, sought, trashed);
  const unmatched = new Map();
  if (followArchived) {
    for (const entries of claims.values()) {
      for (const snapshot of entries) {
        if (!snapshot.some(entry => indexed.has(key(entry)))) {
          for (const entry of snapshot) unmatched.set(key(entry), entry);
        }
      }
    }
  }
  const archived = unmatched.size ? await readHistoricalMatches(tx, library, unmatched) : new Map();
  const links = new Map(), candidates = new Map();
  for (const [id, snapshots] of sources) {
    if (exact.has(id)) {
      const canonical = redirects.get(id);
      const replacement = canonical && (exact.get(canonical) ?? retained.get(canonical))?.item;
      links.set(id, replacement ? {item: replacement, matchedBy: "duplicate"} : {item: exact.get(id).item, matchedBy: "id"});
      continue;
    }
    if (aliases.has(id)) {
      const target = aliases.get(id);
      const item = (exact.get(target) ?? retained.get(target))?.item;
      links.set(id, item ? {item, matchedBy: "alias"} : {status: "embedded"});
      continue;
    }
    const entries = claims.get(id);
    const perSnapshot = entries.map(keys => {
      const active = keys.map(entry => indexed.get(key(entry))).filter(Boolean);
      const hits = active.length ? active : keys.map(entry => archived.get(key(entry))).filter(Boolean);
      const doi = hits.find(hit => hit.kind === "doi");
      return doi ? [doi] : hits;
    });
    const matches = perSnapshot.flat();
    const targets = new Set(matches.map(match => match.item));
    if (targets.size > 1 || matches.some(match => Number(match.count) > 1)) {
      links.set(id, {status: "ambiguous"});
      continue;
    }
    links.set(id, {status: "embedded"});
    if (perSnapshot.every(rows => rows.length)) {
      const [itemId] = targets;
      const isbns = new Set(matches.filter(match => match.kind === "isbn").map(match => match.value));
      const historical = matches.find(match => match.matchedBy === "duplicate") ?? matches.find(match => match.matchedBy);
      const matchedBy = historical?.matchedBy ?? (matches.some(match => match.kind === "doi") ? "doi" : isbns.size ? "isbn" : "url");
      const types = new Set(snapshots.filter((_, i) => entries[i][0]?.kind === "url").map(snapshot => snapshot.type));
      const dois = new Set(entries.flat().filter(entry => entry.kind === "doi").map(entry => entry.value));
      candidates.set(id, {itemId, matchedBy, types, isbns, dois});
    }
  }
  const candidateIds = [...new Set([...candidates.values()].map(({itemId}) => itemId))];
  const records = await readSnapshots(tx, library, candidateIds, project);
  for (const [id, {itemId, matchedBy, types, isbns, dois}] of candidates) {
    const item = records.get(itemId)?.item;
    if (!item || (types.size && (types.size !== 1 || !types.has(item.type)))) continue;
    if (isbns.size) {
      if (item.type !== "book") continue;
      const present = new Set(bookIsbns(item));
      // History can supply a missing ISBN for the link lookup. A different edition stays unresolved.
      if ((!["alias", "duplicate"].includes(matchedBy) || present.size) && [...isbns].some(isbn => !present.has(isbn))) continue;
      const doi = identifiers(item).find(entry => entry.kind === "doi");
      if (dois.size > 1 || (dois.size && doi && !dois.has(doi.digest))) continue;
    }
    links.set(id, {item, matchedBy});
  }
  return links;
}
