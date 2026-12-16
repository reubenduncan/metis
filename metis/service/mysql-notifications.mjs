const hintTable = "metis_live_hints";
const pollIntervalMs = 65;
const retryIntervalMs = 1000;
const batchSize = 250;

export async function signalMysqlLive(tx, library, kind, note = null) {
  try {
    await tx(hintTable).insert({library, kind, version: 1, note}).onConflict(["library", "kind"])
      .merge({version: tx.raw("?? + 1", ["version"]), note});
  } catch (error) {
    // A rolling upgrade can still serve writes before the hints table exists.
    if (error.code !== "ER_NO_SUCH_TABLE") throw error;
  }
}

export function mysqlNotifications(db, env = process.env) {
  if (db.client.config.client !== "mysql2" || env.METIS_MYSQL_NOTIFICATIONS === "0") return null;
  const subscriptions = new Map();
  let timer, pending, closed = false;

  function deliver(entry, kind, note) {
    for (const receive of entry.receivers) receive(kind, note);
  }

  function reconcile(library, entry, next) {
    if (subscriptions.get(library) !== entry || closed) return;
    const previous = entry.state;
    entry.state = next;
    if (previous === undefined || previous?.fence !== next?.fence || Boolean(previous) !== Boolean(next)) {
      deliver(entry, "resync");
    } else if (next && previous.access?.version !== next.access?.version) {
      // Both feeds recheck access before sending data and close revoked sessions.
      deliver(entry, "access");
    } else if (next) {
      if (previous.cursor !== next.cursor) deliver(entry, "changes");
      if (previous.notes?.version !== next.notes?.version) {
        // A single committed hint identifies one room. If several writes were
        // coalesced between polls, check all active rooms for the library.
        const single = next.notes && BigInt(next.notes.version) === BigInt(previous.notes?.version ?? 0) + 1n;
        deliver(entry, "notes", single ? next.notes.note ?? undefined : undefined);
      }
      if (previous.presence?.version !== next.presence?.version) deliver(entry, "presence");
    }
  }

  async function poll() {
    const entries = [...subscriptions];
    for (let i = 0; i < entries.length && !closed; i += batchSize) {
      const batch = entries.slice(i, i + batchSize);
      const rows = await db("metis_libraries as library").whereIn("library.id", batch.map(([id]) => id))
        .leftJoin(`${hintTable} as hint`, "hint.library", "library.id")
        .select("library.id", "library.cursor", "library.write_fence", "hint.kind", "hint.version", "hint.note");
      const states = new Map();
      for (const {id, cursor, write_fence: fence, kind, version, note} of rows) {
        const state = states.get(id) ?? {cursor, fence};
        if (["notes", "access", "presence"].includes(kind)) state[kind] = {version, note};
        states.set(id, state);
      }
      for (const [id, entry] of batch) reconcile(id, entry, states.get(id) ?? null);
    }
  }

  function schedule(wait) {
    if (closed || pending || timer || !subscriptions.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      pending = poll().then(() => pollIntervalMs, () => {
        for (const entry of subscriptions.values()) entry.state = undefined;
        return retryIntervalMs;
      }).then(wait => {
        pending = undefined;
        schedule(wait);
      });
    }, wait);
    timer.unref();
  }

  return {
    subscribe(library, receive) {
      if (closed) return null;
      const entry = subscriptions.get(library) ?? {receivers: new Set(), state: undefined};
      entry.receivers.add(receive);
      subscriptions.set(library, entry);
      schedule(0);
      const connected = () => !closed && entry.receivers.has(receive) && entry.state !== undefined;
      return {
        connected,
        wake() {
          if (!connected()) return;
          clearTimeout(timer);
          timer = undefined;
          schedule(0);
        },
        close() {
          if (!entry.receivers.delete(receive)) return;
          if (!entry.receivers.size) subscriptions.delete(library);
          if (!subscriptions.size) {
            clearTimeout(timer);
            timer = undefined;
          }
        }
      };
    },
    async close() {
      closed = true;
      subscriptions.clear();
      clearTimeout(timer);
      await pending;
    }
  };
}
