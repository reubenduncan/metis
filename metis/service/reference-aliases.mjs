import {duplicateTargets} from "./duplicates.mjs";
import {ApiError, isUuid} from "./errors.mjs";
import {identifiers, referenceTypeValue, uuidFromText} from "./identifiers.mjs";
import {bookIsbns, singleIsbn} from "../citations/isbns.mjs";
import {referenceIdentifiers} from "../citations/reference-identifiers.mjs";

const batchSize = 500;
export const aliasTable = "metis_reference_aliases";
export const aliasIdentifierTable = "metis_reference_alias_identifiers";
const isbnLimit = 8;

function validIdentifier({kind, value, type}) {
  if (typeof value !== "string") return false;
  if (kind === "url") return Boolean(referenceIdentifiers({urlDigest: value, type}));
  if (type !== undefined) return false;
  if (kind === "isbn") return singleIsbn(value) === value;
  return kind === "doi" && /^[a-f0-9]{64}$/.test(value);
}

export function packagedAliasIdentifiers(input, aliases) {
  if (input === undefined) return [];
  const invalid = () => new ApiError(422, "The package contains invalid earlier reference identifiers");
  if (!Array.isArray(input) || input.length > aliases.length * (isbnLimit + 2)) throw invalid();
  const ids = new Set(aliases), seen = new Map(), entries = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") throw invalid();
    const {id, kind, value, type} = raw;
    if (!ids.has(id) || !validIdentifier({kind, value, type})) throw invalid();
    const key = id + ":" + kind;
    if (!seen.has(key)) seen.set(key, new Set());
    const group = seen.get(key);
    if (group.has(value) || group.size >= (kind === "isbn" ? isbnLimit : 1)) throw invalid();
    group.add(value);
    entries.push({id, kind, value, ...(kind === "url" && {type})});
  }
  return entries;
}

function identifierId(alias, kind, value, type) {
  return uuidFromText("metis:reference-alias-identifier:v1", [alias, kind, value, type].join(":"));
}

export function validArchivedAliasIdentifier({id, reference_alias: alias, kind, fingerprint: value, item_type: type}) {
  return isUuid(alias) && typeof type === "string" && (kind === "url" || !type) &&
    validIdentifier({kind, value, type: type || undefined}) && id === identifierId(alias, kind, value, type);
}

export function currentAliasIdentifiers(data) {
  const entries = identifiers(data).map(({kind, digest: value}) =>
    ({id: data.id, kind, value, ...(kind === "url" && {type: data.type})})).filter(validIdentifier);
  return entries.concat(bookIsbns(data).slice(0, isbnLimit).map(value => ({id: data.id, kind: "isbn", value})));
}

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

export async function addAliasIdentifiers(tx, library, knownAliases, entries, recordChanged) {
  if (!entries.length) return;
  const candidates = [...new Set(entries.filter(({id}) => knownAliases.has(id)).map(({id}) => id))];
  const available = new Set(candidates);
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const rows = await tx(aliasIdentifierTable).where({library}).whereIn("reference_alias", candidates.slice(offset, offset + batchSize))
      .distinct("reference_alias");
    for (const {reference_alias: id} of rows) available.delete(id);
  }
  // Give each alias one portable snapshot. Later imports can add earlier UUIDs without overwriting a known snapshot.
  const rows = entries.filter(({id}) => available.has(id)).map(({id: alias, kind, value, type = ""}) =>
    ({library, id: identifierId(alias, kind, value, type), reference_alias: alias, kind, fingerprint: value, item_type: type}));
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    await tx(aliasIdentifierTable).insert(batch);
    for (const {id} of batch) recordChanged("reference_alias_identifiers", id);
  }
}

export async function exportedAliasIdentifiers(tx, library, aliases, archived) {
  const entries = [];
  for (let offset = 0; offset < aliases.length; offset += batchSize) {
    const rows = await tx(aliasIdentifierTable).where({library}).whereIn("reference_alias", aliases.slice(offset, offset + batchSize))
      .select("reference_alias as id", "kind", "fingerprint as value", "item_type as type");
    for (const {id, kind, value, type} of rows) entries.push({id, kind, value, ...(kind === "url" && {type})});
  }
  for (let offset = 0; offset < archived.length; offset += batchSize) {
    const batch = archived.slice(offset, offset + batchSize);
    const rows = await tx("metis_item_identifiers as identifiers").where("identifiers.library", library).whereIn("identifiers.item", batch)
      .join("metis_items as items", join => join.on("items.library", "identifiers.library").on("items.id", "identifiers.item"))
      .select("identifiers.item as id", "identifiers.kind", "identifiers.digest as value", {type: referenceTypeValue(tx, "items.payload")});
    for (const {id, kind, value, type} of rows) {
      const entry = {id, kind, value, ...(kind === "url" && {type: type?.toString()})};
      if (validIdentifier(entry)) entries.push(entry);
    }
    const books = await tx("metis_item_isbns").where({library}).whereIn("item", batch).orderBy("isbn").select("item", "isbn");
    const counts = new Map();
    for (const {item: id, isbn: value} of books) {
      const count = counts.get(id) ?? 0;
      if (count >= isbnLimit) continue;
      entries.push({id, kind: "isbn", value});
      counts.set(id, count + 1);
    }
  }
  return entries.sort((left, right) => left.id.localeCompare(right.id) || left.kind.localeCompare(right.kind) || left.value.localeCompare(right.value));
}
