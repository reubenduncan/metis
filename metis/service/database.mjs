import {readdirSync} from "node:fs";
import {extname} from "node:path";
import knex from "knex";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";

const unavailableCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE",
  "PROTOCOL_CONNECTION_LOST"
]);
const unavailableSqlStates = new Set(["57P01", "57P02", "57P03", "25006", "53300"]);
const unavailableMessages = new Set(["Connection terminated unexpectedly", "Connection terminated", "timeout expired",
  "Client has encountered a connection error and is not queryable", "Client was closed and is not queryable",
  "Can't add new command when connection is in closed state"]);

export function databaseUnavailable(error) {
  // Knex prefixes query errors with the rendered SQL and a separator.
  const message = typeof error?.message === "string" ? error.message.split(" - ").at(-1) : undefined;
  // mysql2 exposes the SQLSTATE separately from its driver-specific error code.
  const sqlState = error?.sqlState ?? error?.code;
  return error instanceof knex.KnexTimeoutError || unavailableCodes.has(error?.code) ||
    unavailableSqlStates.has(sqlState) || /^08[A-Z0-9]{3}$/.test(sqlState) || unavailableMessages.has(message);
}

export function databasePoolStats(db, pool) {
  const connections = db.client.pool;
  return {pool, used: connections.numUsed(), idle: connections.numFree(), waiting: connections.numPendingAcquires(),
    capacity: connections.max};
}

const migrationFiles = new Map();
const unavailable = {writable: false, schema: false};

export function databaseReadiness(db, table) {
  const {directory, tableName, loadExtensions} = db.client.config.migrations;
  let expected = migrationFiles.get(directory);
  if (!expected) {
    expected = readdirSync(directory).filter(name => loadExtensions.includes(extname(name)));
    if (!expected.length) throw new Error("The server image has no database migrations for " + table);
    migrationFiles.set(directory, expected);
  }
  const writable = db.client.config.client === "pg"
    ? "not pg_is_in_recovery() and current_setting('transaction_read_only') = 'off'"
    : "not (@@global.read_only or @@global.super_read_only or @@session.transaction_read_only or @@global.innodb_read_only)";
  let state = unavailable, expires = 0, schemaExpires = 0, pending, response;

  function probe(recheck = false) {
    if (!pending && (recheck || performance.now() >= expires)) {
      // Read the ledger directly so probes never run migrations or require
      // a newer schema's extra migrations to exist in an older image.
      const applied = db(tableName).whereIn("name", expected).countDistinct("name").as("applied_migrations");
      pending = db.select(db.raw(`(${writable}) as writable`), db(table).select("id").limit(1).as("schema_check"), applied)
        .first().timeout(1000).then(row => ({
          writable: row?.writable === true || Number(row?.writable) === 1,
          schema: Number(row?.applied_migrations) === expected.length
        }), () => unavailable).then(result => {
          state = result;
          const now = performance.now();
          expires = now + 500;
          schemaExpires = result.schema ? now + 10_000 : 0;
          pending = undefined;
          return state;
        });
      // A busy pool can take longer than the edge's health budget. Concurrent
      // checks share the result and the pending acquire stays bounded to one.
      response = Promise.race([pending, delay(1000, unavailable, {ref: false})]);
    }
    return pending ? response : Promise.resolve(state);
  }
  return {
    async writer() {
      const result = await probe();
      return result.writable && result.schema;
    },
    async schema({recheck = false} = {}) {
      if (!recheck && performance.now() < schemaExpires) return true;
      return (await probe(recheck)).schema;
    }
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
  const mysql = connection?.mysql;
  const protocol = mysql ? "mysql:" : new URL(connection).protocol;
  const client = { "postgres:": "pg", "postgresql:": "pg", "mysql:": "mysql2" }[protocol];
  if (!client) throw new Error("Expected a MySQL or PostgreSQL connection URL");
  // Keep BIGINT change cursors exact on mysql2 and pg.
  let settings = connection;
  if (mysql) settings = {...mysql, supportBigNumbers: true, bigNumberStrings: true};
  else if (client === "mysql2") {
    const url = new URL(connection);
    url.searchParams.set("supportBigNumbers", "true");
    url.searchParams.set("bigNumberStrings", "true");
    settings = url.href;
  }
  return knex({client, connection: settings, acquireConnectionTimeout,
    pool: {min: 0, max: maxConnections},
    migrations: {
      directory: fileURLToPath(new URL(directory, import.meta.url)),
      loadExtensions: [".cjs"],
      tableName
    }
  });
}
