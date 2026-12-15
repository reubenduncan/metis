import {ApiError, uuid} from "./errors.mjs";
import {normalizedDoi, normalizedUrl} from "./identifiers.mjs";
import {dateText} from "../citations/dates.mjs";

const pageSize = 25;
const candidateBatchSize = 256;

function matching(db, library, kind) {
  if (!["doi", "url", "isbn"].includes(kind)) throw new ApiError(400, "Unknown duplicate identifier kind");
  const isbn = kind === "isbn";
  const key = isbn ? "keys.isbn" : "keys.digest";
  const keys = db((isbn ? "metis_item_isbns" : "metis_item_identifiers") + " as keys").where("keys.library", library);
  if (!isbn) keys.where("keys.kind", kind);
  const rows = keys.clone()
    .join("metis_items as items", join => join.on("items.library", "keys.library").on("items.id", "keys.item"))
    .where("items.trashed", false);
  return {rows, keys, key, validate(value) {
    if (!(isbn ? /^\d{13}$/ : /^[a-f0-9]{64}$/).test(value ?? "")) throw new ApiError(400, "Invalid duplicate identifier key");
    return value;
  }};
}

export function duplicateReview(db, library) {
  return {
    list(kind, after) {
      return db.transaction(async tx => {
        const {rows, keys, key, validate} = matching(tx, library, kind);
        let cursor = after == null ? null : validate(after);
        const result = [];
        // A unique indexed value cannot have two active references. Read and
        // page the candidate keys before joining to the reference table.
        while (result.length <= pageSize) {
          const query = keys.clone().select({key}).groupBy(key).havingRaw("COUNT(*) > 1").orderBy(key).limit(candidateBatchSize);
          if (cursor != null) query.where(key, ">", cursor);
          const candidates = await query;
          if (!candidates.length) break;
          const active = await rows.clone().whereIn(key, candidates.map(candidate => candidate.key))
            .groupBy(key).orderBy(key).limit(pageSize + 1 - result.length).select({key}).count({count: "*"})
            .min({sample: tx.raw("cast(?? as char(36))", ["items.id"])}).havingRaw("COUNT(*) > 1");
          result.push(...active);
          if (candidates.length < candidateBatchSize) break;
          cursor = candidates.at(-1).key;
        }
        const page = result.slice(0, pageSize);
        const samples = await tx("metis_items").where({library}).whereIn("id", page.map(group => group.sample))
          .select("id", "title", "payload");
        const examples = new Map(samples.map(sample => [sample.id, sample]));
        const groups = page.map(({key, sample, count}) => {
          const {title, payload} = examples.get(sample);
          const item = JSON.parse(payload);
          const identifier = kind === "doi" ? normalizedDoi(item.DOI) : kind === "url" ? normalizedUrl(item.URL) : key;
          return {key, identifier, title, count: Number(count)};
        });
        return {groups, next: result.length > pageSize ? page.at(-1).key : null};
      }, {isolationLevel: "repeatable read"});
    },
    async members(kind, group, after) {
      const {rows, key, validate} = matching(db, library, kind);
      rows.where(key, validate(group));
      if (after != null) rows.where("items.id", ">", uuid(after));
      const result = await rows.orderBy("items.id").limit(pageSize + 1)
        .select("items.id", "items.revision", "items.title", "items.payload");
      const items = result.slice(0, pageSize).map(({id, revision, title, payload}) => {
        const data = JSON.parse(payload);
        const creator = Array.isArray(data.author) ? data.author[0] : null;
        return {id, revision, title, type: data.type, date: dateText(data.issued),
          creator: creator?.literal || [creator?.given, creator?.family].filter(Boolean).join(" "),
          doi: normalizedDoi(data.DOI)};
      });
      return {items, next: result.length > pageSize ? items.at(-1).id : null};
    }
  };
}

// Map reference IDs to edges first, then reuse the resolved tail of each path.
export function canonicalIds(links) {
  const resolved = new Map();
  for (const id of links.keys()) {
    if (resolved.has(id)) continue;
    const path = new Set();
    let current = id;
    while (links.get(current) && !resolved.has(current) && !path.has(current)) {
      path.add(current);
      current = links.get(current);
    }
    const target = path.has(current) ? null : resolved.has(current) ? resolved.get(current) : current;
    for (const seen of path) resolved.set(seen, target);
  }
  return resolved;
}

async function duplicateEdges(tx, library, seeds) {
  const links = new Map(seeds);
  let pending = [...new Set(links.values())].filter(id => !links.has(id));
  while (pending.length) {
    const next = new Set();
    for (let offset = 0; offset < pending.length; offset += 500) {
      const rows = await tx("metis_items").where({library})
        .whereIn("id", pending.slice(offset, offset + 500)).select("id", "duplicate_of");
      for (const {id, duplicate_of: target} of rows) {
        links.set(id, target);
        if (target) next.add(target);
      }
    }
    for (const id of pending) if (!links.has(id)) links.set(id, null);
    pending = [...next].filter(id => !links.has(id));
  }
  return links;
}

export async function duplicateTargets(tx, library, seeds) {
  return canonicalIds(await duplicateEdges(tx, library, seeds));
}

export async function duplicatePath(tx, library, id, target) {
  const links = await duplicateEdges(tx, library, [[id, target]]);
  const path = new Set();
  for (let current = id; current; current = links.get(current)) {
    if (path.has(current)) return [];
    path.add(current);
  }
  return [...path];
}
