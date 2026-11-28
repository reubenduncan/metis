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
        if (existing) await trx("metis_items").where({library, id}).update({revision, payload});
        else await trx("metis_items").insert({library, id, revision, payload});
        await trx("metis_libraries").where({id: library}).update({cursor});
        await trx("metis_changes").insert({library, cursor, request_id: requestId, digest, result: JSON.stringify(result)});
        return result;
      });
    }
  };
}
