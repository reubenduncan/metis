import {randomUUID} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {libraryChange} from "./changes.mjs";

const collectionRows = (db, library) => db("metis_collections").where({library});
const membershipRows = (db, library) => db("metis_collection_items").where({library});
const visible = ["id", "name", "parent", "revision"];

export async function verifyCollectionTree(db, library) {
  const rows = await collectionRows(db, library).where({deleted: false}).select("id", "parent");
  const parents = new Map(rows.map(({id, parent}) => [id, parent]));
  const verified = new Set();
  for (const id of parents.keys()) {
    const path = new Set();
    for (let current = id; current && !verified.has(current); current = parents.get(current)) {
      if (!parents.has(current) || path.has(current)) throw new Error("Archive contains an invalid collection hierarchy");
      path.add(current);
    }
    for (const entry of path) verified.add(entry);
  }
  const bad = await db("metis_collection_items as membership")
    .join("metis_collections as collection", join => join.on("collection.library", "membership.library").on("collection.id", "membership.collection"))
    .where({"membership.library": library, "collection.deleted": true}).first("membership.id");
  if (bad) throw new Error("Archive contains references to a deleted collection");
}

export function collections(db, library) {
  async function write(id, requestId, body, actor, deletion = false) {
    uuid(id);
    const {baseRevision} = body;
    if (!Number.isSafeInteger(baseRevision) || baseRevision < (deletion ? 1 : 0)) throw new ApiError(400, "Expected a valid base revision");
    const name = deletion ? null : typeof body.name === "string" ? body.name.trim() : "";
    if (!deletion && (!name || name.length > 240 || /[\p{Cc}]/u.test(name))) throw new ApiError(400, "Expected a collection name");
    const parent = deletion || body.parent == null ? null : uuid(body.parent);
    return libraryChange(db, library, requestId, ["collection", deletion, id, baseRevision, name, parent], actor, async tx => {
      const rows = collectionRows(tx, library);
      const existing = await rows.clone().where({id}).first();
      if (existing?.deleted || (existing?.revision ?? 0) !== baseRevision) {
        const current = existing && !existing.deleted
          ? {id, name: existing.name, parent: existing.parent, revision: existing.revision} : null;
        throw new ApiError(409, "Collection revision conflict", {current});
      }
      const revision = baseRevision + 1;
      const receipt = {kind: "collection", id, revision};
      if (deletion) {
        const child = await rows.clone().where({parent: id, deleted: false}).first("id");
        const member = await membershipRows(tx, library).where({collection: id}).first("id");
        if (child || member) throw new ApiError(409, "Move children and remove references before deleting this collection");
        await rows.clone().where({id}).update({revision, deleted: true, parent: null});
        return {...receipt, deleted: true};
      }

      const visited = new Set([id]);
      for (let current = parent; current;) {
        if (visited.has(current)) throw new ApiError(409, "A collection cannot contain itself or an ancestor");
        visited.add(current);
        const row = await rows.clone().where({id: current, deleted: false}).first("parent");
        if (!row) throw new ApiError(404, "Parent collection not found");
        current = row.parent;
      }
      const data = {name, parent, revision};
      if (existing) await rows.clone().where({id}).update(data);
      else await tx("metis_collections").insert({library, id, ...data});
      return {...receipt, name, parent};
    }, {journal: () => ["collections", id]});
  }

  return {
    async list(after) {
      const query = collectionRows(db, library).where({deleted: false}).orderBy("id").limit(201);
      if (after) query.where("id", ">", uuid(after));
      const rows = await query.select(visible);
      return {collections: rows.slice(0, 200), next: rows.length > 200 ? rows[199].id : null};
    },
    async forItem(id) {
      uuid(id);
      const rows = await membershipRows(db, library).where({item: id}).orderBy("collection").select("collection");
      return rows.map(({collection}) => collection);
    },
    put: write,
    remove: (id, requestId, body, actor) => write(id, requestId, body, actor, true),
    async membership(id, item, requestId, present, actor) {
      uuid(id);
      uuid(item);
      return libraryChange(db, library, requestId, ["collection-membership", id, item, present], actor, async tx => {
        const collection = await collectionRows(tx, library).where({id, deleted: false}).first("revision");
        if (!collection) throw new ApiError(404, "Collection not found");
        const reference = await tx("metis_items").where({library, id: item}).first("trashed");
        if (!reference) throw new ApiError(404, "Reference not found");
        if (reference.trashed) throw new ApiError(409, "Restore this reference from Trash before changing its collections");
        if (present) {
          await tx("metis_collection_items").insert({library, id: randomUUID(), collection: id, item})
            .onConflict(["library", "collection", "item"]).ignore();
        } else await membershipRows(tx, library).where({collection: id, item}).delete();
        return {kind: "collection-membership", id, item, present, revision: collection.revision};
      }, {journal: () => ["collection_items", id, item]});
    }
  };
}
