import * as Y from "yjs";
import knex from "knex";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function uuid(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) {
    throw new ApiError(400, "Expected a lowercase UUID");
  }
  return value;
}

export async function openLibrary(connection, libraryId) {
  uuid(libraryId);
  const protocol = new URL(connection).protocol;
  const client = { "postgres:": "pg", "postgresql:": "pg", "mysql:": "mysql2" }[protocol];
  if (!client) throw new Error("Expected a MySQL or PostgreSQL connection URL");
  const db = knex({client, connection, migrations: {
    directory: fileURLToPath(new URL("./migrations/", import.meta.url)), loadExtensions: [".cjs"],
    tableName: "metis_migrations"
  }});
  try {
    await db.migrate.latest();
    await db("metis_libraries").insert({id: libraryId}).onConflict("id").ignore();
  } catch (error) {
    await db.destroy();
    throw error;
  }
  const library = libraryId;
  return {
    close: () => db.destroy(),
    async note(id) {
      const row = await db("metis_notes").where({library, id: uuid(id)}).first("revision", "snapshot");
      return row ?? {revision: 0, snapshot: "AAA="};
    },
    async mergeNote(id, update) {
      uuid(id);
      if (!Buffer.isBuffer(update) || !update.length || update.length > 256 * 1024) {
        throw new ApiError(400, "Invalid note update size");
      }
      // Decode before taking the database lock. mergeUpdates retains offline
      // operations whose dependencies have not arrived yet.
      try { Y.decodeUpdate(update); }
      catch { throw new ApiError(400, "Invalid Yjs update"); }
      return db.transaction(async trx => {
        await trx("metis_libraries").where({id: library}).forUpdate().first();
        const row = await trx("metis_notes").where({library, id}).first();
        const merged = row ? Y.mergeUpdates([Buffer.from(row.snapshot, "base64"), update]) : update;
        if (merged.length > 4 * 1024 * 1024) throw new ApiError(413, "Note exceeds snapshot limit");
        const snapshot = Buffer.from(merged).toString("base64");
        if (row && snapshot === row.snapshot) return row.revision;
        const revision = (row?.revision ?? 0) + 1;
        if (row) await trx("metis_notes").where({library, id}).update({revision, snapshot});
        else await trx("metis_notes").insert({library, id, revision, snapshot});
        return revision;
      });
    },
    async list(after, search) {
      const query = db("metis_items").where({library}).orderBy("id").limit(51);
      if (after) query.where("id", ">", uuid(after));
      if (search.length > 500) throw new ApiError(400, "Search text is too long");
      if (search) {
        const literal = search.replace(/[!%_]/g, char => "!" + char);
        query.whereRaw("lower(title) like lower(?) escape '!'", ["%" + literal + "%"]);
      }
      const rows = await query.select("id", "revision", "title");
      const items = rows.slice(0, 50);
      return {items, next: rows.length > 50 ? items.at(-1).id : null};
    },
    async get(id) {
      const row = await db("metis_items").where({library, id: uuid(id)}).first();
      if (!row) throw new ApiError(404, "Item not found");
      return {id, revision: row.revision, data: JSON.parse(row.payload)};
    },
    async changes(after) {
      if (!/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) {
        throw new ApiError(400, "Invalid change cursor");
      }
      const rows = await db("metis_changes").where({library}).where("cursor", ">", after)
        .orderBy("cursor").limit(100).select("result");
      return rows.map(row => JSON.parse(row.result));
    },
    async put(id, requestId, baseRevision, data) {
      uuid(id);
      uuid(requestId);
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 ||
          !data || typeof data !== "object" || Array.isArray(data) ||
          typeof data.type !== "string" || !data.type.trim() ||
          typeof data.title !== "string" || !data.title.trim()) {
        throw new ApiError(400, "Expected a base revision and bibliographic data with type and title");
      }
      if (data.id !== undefined && data.id !== id) throw new ApiError(400, "Item ID mismatch");
      const payload = JSON.stringify({...data, id});
      const digest = createHash("sha256").update(JSON.stringify([id, baseRevision, payload])).digest("hex");
      return db.transaction(async trx => {
        const clock = await trx("metis_libraries").where({id: library}).forUpdate().first();
        const prior = await trx("metis_changes").where({library, request_id: requestId}).first();
        if (prior) {
          if (prior.digest !== digest) throw new ApiError(409, "Idempotency key reused with different content");
          return JSON.parse(prior.result);
        }
        const existing = await trx("metis_items").where({library, id}).first();
        if ((existing?.revision ?? 0) !== baseRevision) throw new ApiError(409, "Item revision conflict");
        const revision = baseRevision + 1;
        const cursor = String(BigInt(clock.cursor) + 1n);
        const result = {id, revision, cursor};
        if (existing) await trx("metis_items").where({library, id}).update({revision, payload, title: data.title});
        else await trx("metis_items").insert({library, id, revision, payload, title: data.title});
        await trx("metis_libraries").where({id: library}).update({cursor});
        await trx("metis_changes").insert({library, cursor, request_id: requestId, digest, result: JSON.stringify(result)});
        return result;
      });
    }
  };
}
