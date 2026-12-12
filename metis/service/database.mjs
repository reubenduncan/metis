import knex from "knex";
import {fileURLToPath} from "node:url";

const unavailableCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE",
  "PROTOCOL_CONNECTION_LOST", "57P01", "57P02", "57P03", "25006", "53300"
]);

export function databaseUnavailable(error) {
  return error instanceof knex.KnexTimeoutError || unavailableCodes.has(error?.code) ||
    /^08[A-Z0-9]{3}$/.test(error?.code) ||
    ["Connection terminated unexpectedly", "Connection terminated", "timeout expired",
      "Client has encountered a connection error and is not queryable"].includes(error?.message);
}

export function databasePoolStats(db, pool) {
  const connections = db.client.pool;
  return {pool, used: connections.numUsed(), idle: connections.numFree(), waiting: connections.numPendingAcquires(),
    capacity: connections.max};
}

export function databaseEpochMs(db) {
  return db.raw(db.client.config.client === "pg"
    ? "floor(extract(epoch from statement_timestamp()) * 1000)::bigint"
    : "timestampdiff(microsecond, '1970-01-01 00:00:00', utc_timestamp(3)) div 1000");
}

export function database(connection, {
  directory = "./migrations/", tableName = "metis_migrations", maxConnections = 10, acquireConnectionTimeout
} = {}) {
  const protocol = new URL(connection).protocol;
  const client = { "postgres:": "pg", "postgresql:": "pg", "mysql:": "mysql2" }[protocol];
  if (!client) throw new Error("Expected a MySQL or PostgreSQL connection URL");
  // Keep BIGINT change cursors exact on mysql2 and pg.
  const options = client === "mysql2" ? new URL(connection) : null;
  if (options) {
    options.searchParams.set("supportBigNumbers", "true");
    options.searchParams.set("bigNumberStrings", "true");
  }
  return knex({client, connection: options?.href ?? connection, acquireConnectionTimeout,
    pool: {min: 0, max: maxConnections},
    migrations: {
      directory: fileURLToPath(new URL(directory, import.meta.url)),
      loadExtensions: [".cjs"],
      tableName
    }
  });
}
