import knex from "knex";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";

const unavailableCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE",
  "PROTOCOL_CONNECTION_LOST", "57P01", "57P02", "57P03", "25006", "53300"
]);
const unavailableMessages = new Set(["Connection terminated unexpectedly", "Connection terminated", "timeout expired",
  "Client has encountered a connection error and is not queryable"]);

export function databaseUnavailable(error) {
  // Knex prefixes query errors with the rendered SQL and a separator.
  const message = typeof error?.message === "string" ? error.message.split(" - ").at(-1) : undefined;
  return error instanceof knex.KnexTimeoutError || unavailableCodes.has(error?.code) ||
    /^08[A-Z0-9]{3}$/.test(error?.code) || unavailableMessages.has(message);
}

export function databasePoolStats(db, pool) {
  const connections = db.client.pool;
  return {pool, used: connections.numUsed(), idle: connections.numFree(), waiting: connections.numPendingAcquires(),
    capacity: connections.max};
}

export function writerReadiness(db, table) {
  const writable = db.client.config.client === "pg"
    ? "not pg_is_in_recovery() and current_setting('transaction_read_only') = 'off'"
    : "not (@@global.read_only or @@global.super_read_only or @@session.transaction_read_only or @@global.innodb_read_only)";
  let healthy = false, expires = 0, pending, response;

  return function probe() {
    if (!pending && performance.now() >= expires) {
      // Probe the application's connection pool and a schema table. An empty
      // shard is ready once the schema and SQL writer are available.
      pending = db.select(db.raw(`(${writable}) as writable`), db(table).select("id").limit(1).as("schema_check"))
        .first().timeout(1000).then(row => row?.writable === true || Number(row?.writable) === 1, () => false)
        .then(value => {
          healthy = value;
          expires = performance.now() + 500;
          pending = undefined;
          return healthy;
        });
      // A busy pool can take longer than the edge's health budget. Concurrent
      // checks share the result and the pending acquire stays bounded to one.
      response = Promise.race([pending, delay(1000, false, {ref: false})]);
    }
    return pending ? response : Promise.resolve(healthy);
  };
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
