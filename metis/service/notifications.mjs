import {Client} from "pg";
import {mysqlNotifications, signalMysqlLive} from "./mysql-notifications.mjs";

const channel = "metis_live_v1";
const payload = /^([a-f0-9-]{36})\/(changes|access|notes|presence)(?:\/([a-f0-9-]{36}))?$/;
export const liveRecheckMs = 2000;

export function databaseNotifications(db, connection, env = process.env) {
  return db.client.config.client === "mysql2" ? mysqlNotifications(db, env) : postgresNotifications(connection, env);
}

export function signalLive(tx, library, kind) {
  return tx.client.config.client === "pg"
    ? tx.raw("select pg_notify('metis_live_v1', ?)", [library + "/" + kind])
    : signalMysqlLive(tx, library, kind);
}

export function postgresNotifications(connection, env = process.env) {
  if (env.METIS_POSTGRES_NOTIFICATIONS === "0" || !["postgres:", "postgresql:"].includes(new URL(connection).protocol)) return null;
  const subscriptions = new Map();
  let session, timer, closeTask, closed = false, listening = false, retry = 250;

  function deliver(library, kind, note) {
    for (const receive of subscriptions.get(library) ?? []) receive(kind, note);
  }

  function disconnect() {
    clearTimeout(timer);
    timer = undefined;
    listening = false;
    const client = session;
    session = undefined;
    if (client) closeTask = Promise.all([closeTask, client.end().catch(() => {})]).then(() => {});
    return closeTask;
  }

  function connect() {
    if (closed || !subscriptions.size || session || timer) return;
    const client = new Client({connectionString: connection, application_name: "metis-live",
      connectionTimeoutMillis: 3000, query_timeout: 3000, keepAlive: true, keepAliveInitialDelayMillis: 1000});
    session = client;
    function lost() {
      if (session !== client) return;
      void disconnect();
      if (closed || !subscriptions.size) return;
      timer = setTimeout(() => { timer = undefined; connect(); }, retry + Math.floor(Math.random() * 100));
      timer.unref();
      retry = Math.min(retry * 2, 5000);
    }
    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", message => {
      if (session !== client || message.channel !== channel) return;
      const matched = payload.exec(message.payload ?? "");
      if (matched) deliver(matched[1], matched[2], matched[3]);
    });
    void (async () => {
      await client.connect();
      if (session !== client) return;
      await client.query("LISTEN " + channel);
      if (session !== client) return;
      listening = true;
      retry = 250;
      // Catch up after LISTEN commits, including writes between connections.
      for (const library of subscriptions.keys()) deliver(library, "resync");
    })().catch(lost);
  }

  return {
    subscribe(library, receive) {
      if (closed) return null;
      const receivers = subscriptions.get(library) ?? new Set();
      subscriptions.set(library, receivers);
      receivers.add(receive);
      connect();
      return {
        connected: () => listening,
        close() {
          if (!receivers.delete(receive)) return;
          if (!receivers.size) subscriptions.delete(library);
          if (!subscriptions.size) {
            retry = 250;
            void disconnect();
          }
        }
      };
    },
    async close() {
      closed = true;
      subscriptions.clear();
      await disconnect();
    }
  };
}
