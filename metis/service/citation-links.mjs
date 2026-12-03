import {isUuid} from "./errors.mjs";
import {identifiers} from "./identifiers.mjs";
import {bibliographicSnapshot} from "../citations/manifest.mjs";

const key = ({kind, digest}) => kind + ":" + digest;

async function readSnapshots(tx, library, ids) {
  const snapshots = new Map();
  // Item payloads can include long notes and import evidence. Keep only
  // the portable fields and bound the raw payloads buffered per query.
  for (let offset = 0; offset < ids.length; offset += 32) {
    const batch = ids.slice(offset, offset + 32);
    const rows = await tx("metis_items").where({library}).whereIn("id", batch).select("id", "payload");
    for (const {id, payload} of rows) {
      try { snapshots.set(id, bibliographicSnapshot(JSON.parse(payload))); }
      catch { snapshots.set(id, null); }
    }
  }
  return snapshots;
}

export function citationLinks(db, library, sources) {
  return db.transaction(async tx => {
    const exact = await readSnapshots(tx, library, [...sources.keys()].filter(isUuid));
    const claims = new Map(), sought = new Map();
    for (const [id, snapshots] of sources) {
      if (exact.has(id)) continue;
      // A DOI takes precedence over a publisher URL. The latter can be
      // reused across editions and is considered only without a DOI.
      const entries = snapshots.map(snapshot => identifiers(snapshot)[0]);
      claims.set(id, entries);
      for (const entry of entries) if (entry) sought.set(key(entry), [entry.kind, entry.digest]);
    }
    const counts = await tx("metis_item_identifiers").where({library})
      .whereIn(["kind", "digest"], [...sought.values()]).groupBy("kind", "digest")
      .select("kind", "digest").count({count: "*"})
      .min({item: tx.raw("cast(?? as char(36))", ["item"])});
    const indexed = new Map(counts.map(row => [key(row), row]));
    const links = new Map(), candidates = new Map();
    for (const [id, snapshots] of sources) {
      if (exact.has(id)) {
        links.set(id, {item: exact.get(id), matchedBy: "id"});
        continue;
      }
      const entries = claims.get(id);
      const matches = entries.map(entry => entry && indexed.get(key(entry)));
      const targets = new Set(matches.filter(Boolean).map(match => match.item));
      if (targets.size > 1 || matches.some(match => Number(match?.count) > 1)) {
        links.set(id, {status: "ambiguous"});
        continue;
      }
      links.set(id, {status: "embedded"});
      if (matches.every(Boolean)) {
        const [itemId] = targets;
        const matchedBy = entries.some(entry => entry.kind === "doi") ? "doi" : "url";
        const types = new Set(snapshots.filter((_, i) => entries[i].kind === "url").map(snapshot => snapshot.type));
        candidates.set(id, {itemId, matchedBy, types});
      }
    }
    const candidateIds = [...new Set([...candidates.values()].map(({itemId}) => itemId))];
    const records = await readSnapshots(tx, library, candidateIds);
    for (const [id, {itemId, matchedBy, types}] of candidates) {
      const item = records.get(itemId);
      if (item && (!types.size || types.size === 1 && types.has(item.type))) links.set(id, {item, matchedBy});
    }
    return links;
  }, {isolationLevel: "repeatable read"});
}
