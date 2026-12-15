import {isUuid} from "./errors.mjs";
import {identifiers} from "./identifiers.mjs";
import {bookIsbns} from "./isbns.mjs";
import {bibliographicSnapshot} from "../citations/manifest.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {referenceAliases} from "./reference-aliases.mjs";

const key = ({kind, value}) => kind + ":" + value;

function sourceIdentifiers(snapshot) {
  const [identifier] = identifiers(snapshot);
  const isbns = bookIsbns(snapshot).map(value => ({kind: "isbn", value}));
  if (identifier?.kind === "doi") return [{kind: "doi", value: identifier.digest}, ...isbns];
  if (isbns.length) return isbns;
  return identifier ? [{kind: "url", value: identifier.digest}] : [];
}

async function readMatches(tx, library, sought, trashed = false) {
  const values = [...sought.values()];
  const identifiers = values.filter(entry => entry.kind !== "isbn").map(({kind, value}) => [kind, value]);
  const isbns = values.filter(entry => entry.kind === "isbn").map(entry => entry.value);
  const indexed = new Map();
  const minimum = {item: tx.raw("cast(?? as char(36))", ["item"])};
  const eligible = () => tx("metis_items").where({library, trashed}).select("id");
  if (identifiers.length) {
    const rows = await tx("metis_item_identifiers").where({library})
      .whereIn("item", eligible()).whereIn(["kind", "digest"], identifiers).groupBy("kind", "digest")
      .select("kind", "digest as value").count({count: "*"}).min(minimum);
    for (const row of rows) indexed.set(key(row), row);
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
  return db.transaction(tx => resolveCitationLinks(tx, library, sources), {isolationLevel: "repeatable read"});
}

export async function findReferenceByIdentifiers(tx, library, {doi, isbn, urlDigest, type}) {
  return findIndependentReference(tx, library, {DOI: doi, ISBN: isbn, type: type ?? "book"}, {urlDigest});
}

export async function findIndependentReference(tx, library, reference, {urlDigest, trashed} = {}) {
  const sources = new Map([[null, [reference]]]);
  const matches = await resolveCitationLinks(tx, library, sources, {
    project: ({id, type, DOI, ISBN}) => ({id, type, DOI, ISBN}),
    getIdentifiers: urlDigest ? () => [{kind: "url", value: urlDigest}] : sourceIdentifiers,
    trashed
  });
  return matches.get(null);
}

async function resolveCitationLinks(tx, library, sources, {project, getIdentifiers = sourceIdentifiers, trashed} = {}) {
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
      const hits = keys.map(entry => indexed.get(key(entry))).filter(Boolean);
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
      const matchedBy = matches.some(match => match.kind === "doi") ? "doi" : isbns.size ? "isbn" : "url";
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
      const present = new Set(bookIsbns(item));
      if ([...isbns].some(isbn => !present.has(isbn))) continue;
      const doi = identifiers(item).find(entry => entry.kind === "doi");
      if (dois.size > 1 || (dois.size && doi && !dois.has(doi.digest))) continue;
    }
    links.set(id, {item, matchedBy});
  }
  return links;
}
