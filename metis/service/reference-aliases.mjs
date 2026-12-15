import {duplicateTargets} from "./duplicates.mjs";

const batchSize = 500;
export const aliasTable = "metis_reference_aliases";

export async function referenceAliases(tx, library, ids) {
  const pairs = [];
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const rows = await tx(aliasTable).where({library}).whereIn("id", ids.slice(offset, offset + batchSize)).select("id", "item");
    for (const {id, item} of rows) pairs.push([id, item]);
  }
  if (!pairs.length) return new Map();
  const targets = await duplicateTargets(tx, library, pairs);
  return new Map(pairs.map(([id]) => [id, targets.get(id)]));
}

export async function referenceTransferHistory(tx, library, id) {
  const visited = new Set([id]), aliases = new Set();
  let frontier = [id];
  while (frontier.length) {
    const next = [];
    for (let offset = 0; offset < frontier.length; offset += batchSize) {
      const batch = frontier.slice(offset, offset + batchSize);
      const copies = await tx("metis_items").where({library}).whereIn("duplicate_of", batch).pluck("id");
      const previousIds = await tx(aliasTable).where({library}).whereIn("item", batch).pluck("id");
      for (const previous of previousIds) aliases.add(previous);
      for (const copy of copies) {
        if (!visited.has(copy)) {
          visited.add(copy);
          aliases.add(copy);
          next.push(copy);
        }
      }
    }
    frontier = next;
  }
  return {aliases: [...aliases].sort(), archived: [...visited].slice(1).sort()};
}

export async function addReferenceAliases(tx, library, item, ids, recordChanged) {
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    await tx(aliasTable).insert(batch.map(id => ({library, id, item})));
    for (const id of batch) recordChanged("reference_aliases", id);
  }
}
