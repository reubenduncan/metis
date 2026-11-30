import knex from "knex";
import {fileURLToPath} from "node:url";

export function database(connection, {directory = "./migrations/", tableName = "metis_migrations", maxConnections = 10} = {}) {
  const protocol = new URL(connection).protocol;
  const client = { "postgres:": "pg", "postgresql:": "pg", "mysql:": "mysql2" }[protocol];
  if (!client) throw new Error("Expected a MySQL or PostgreSQL connection URL");
  // Keep BIGINT change cursors exact on mysql2 and pg.
  const options = client === "mysql2" ? new URL(connection) : null;
  if (options) {
    options.searchParams.set("supportBigNumbers", "true");
    options.searchParams.set("bigNumberStrings", "true");
  }
  return knex({client, connection: options?.href ?? connection,
    pool: {min: 0, max: maxConnections},
    migrations: {
      directory: fileURLToPath(new URL(directory, import.meta.url)),
      loadExtensions: [".cjs"],
      tableName
    }
  });
}
