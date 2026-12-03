import * as Y from "yjs";

export const encodeNoteUpdate = bytes => {
  const pieces = [];
  for (let i = 0; i < bytes.length; i += 16000) pieces.push(String.fromCharCode(...bytes.subarray(i, i + 16000)));
  return btoa(pieces.join(""));
};
export const decodeNoteUpdate = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const updateLimit = 256 * 1024;

let database;
function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("metis-shared-notes", 2);
    let blocked = false;
    request.onupgradeneeded = event => {
      const db = request.result;
      if (event.oldVersion < 1) db.createObjectStore("notes");
      const pending = db.createObjectStore("pending", {autoIncrement: true});
      pending.createIndex("note", ["scope", "itemId"]);
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => { database = undefined; db.close(); };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Close older Metis tabs to update note storage"));
    };
  }).catch(error => { database = undefined; throw error; });
  return database;
}

export async function noteOutbox(base, token) {
  const digest = encodeNoteUpdate(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  const scope = base + "/" + digest;
  const db = await openDatabase();
  const key = itemId => base + "/notes/" + itemId + "/" + digest;
  function transaction(mode, run) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["notes", "pending"], mode, mode === "readwrite" ? {durability: "strict"} : undefined);
      const result = run(tx.objectStore("notes"), tx.objectStore("pending"));
      tx.oncomplete = () => resolve(result?.());
      tx.onabort = () => reject(tx.error);
    });
  }
  async function load(itemId) {
    return transaction("readonly", (notes, pending) => {
      const cached = notes.get(key(itemId));
      const entries = pending.index("note").getAll([scope, itemId]);
      return () => ({snapshot: cached.result instanceof Uint8Array ? cached.result : cached.result?.snapshot,
        updates: entries.result.map(entry => entry.update)});
    });
  }
  return {
    load,
    async migrate(itemId, title) {
      return transaction("readwrite", (notes, pending) => {
        const request = notes.get(key(itemId));
        let staged = false;
        request.onsuccess = () => {
          if (!(request.result instanceof Uint8Array)) return;
          pending.add({scope, itemId, title, update: request.result, legacy: true});
          notes.put({snapshot: request.result, revision: null}, key(itemId));
          staged = true;
        };
        return () => staged;
      });
    },
    async stage(itemId, title, updates) {
      return transaction("readwrite", (_notes, pending) => {
        for (const update of updates) pending.add({scope, itemId, title, update});
      });
    },
    async saveSnapshot(itemId, snapshot, revision) {
      return transaction("readwrite", notes => {
        const request = notes.get(key(itemId));
        request.onsuccess = () => {
          const cached = request.result;
          if (Math.max(cached?.revision ?? -1, cached?.ackRevision ?? -1) <= revision) {
            notes.put({snapshot, revision}, key(itemId));
          }
        };
      });
    },
    async acknowledge(itemId, keys, update, revision) {
      return transaction("readwrite", (notes, pending) => {
        const request = notes.get(key(itemId));
        request.onsuccess = () => {
          const cached = request.result;
          if ((cached?.revision ?? -1) < revision) {
            const snapshot = cached?.snapshot ? Y.mergeUpdates([cached.snapshot, update]) : update;
            notes.put({snapshot, revision: cached?.revision ?? null,
              ackRevision: Math.max(cached?.ackRevision ?? -1, revision)}, key(itemId));
          }
          for (const id of keys) pending.delete(id);
        };
      });
    },
    async pending() {
      return transaction("readonly", (_notes, pending) => {
        const drafts = [];
        const request = pending.index("note").openCursor(IDBKeyRange.bound([scope], [scope, []]), "nextunique");
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const {itemId, title} = cursor.value;
          drafts.push({itemId, title});
          cursor.continue();
        };
        return () => drafts;
      });
    },
    async batch(itemId) {
      return transaction("readonly", (_notes, pending) => {
        const entries = [];
        let size = 0;
        const request = pending.index("note").openCursor([scope, itemId]);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const {update, legacy} = cursor.value;
          if (entries.length && (legacy || size + update.length > updateLimit)) return;
          entries.push({key: cursor.primaryKey, update, legacy});
          size += update.length;
          if (!legacy && entries.length < 32) cursor.continue();
        };
        return () => entries;
      });
    },
    async text(itemId) {
      const {snapshot, updates} = await load(itemId);
      const doc = new Y.Doc();
      try {
        for (const update of [snapshot, ...updates]) if (update) Y.applyUpdate(doc, update);
        return doc.getText("body").toString();
      } finally { doc.destroy(); }
    }
  };
}

export async function flushNote(outbox, itemId, request) {
  for (;;) {
    const batch = await outbox.batch(itemId);
    if (!batch.length) return;
    const first = batch[0];
    let update = Y.mergeUpdates(batch.map(entry => entry.update));
    if (first.legacy) {
      const {snapshot, revision} = await request(itemId);
      const remote = decodeNoteUpdate(snapshot);
      await outbox.saveSnapshot(itemId, remote, revision);
      update = Y.diffUpdate(update, Y.encodeStateVectorFromUpdate(remote));
      const merged = Y.mergeUpdates([remote, update]);
      if (merged.length === remote.length && merged.every((byte, index) => byte === remote[index])) {
        await outbox.acknowledge(itemId, [first.key], update, revision);
        continue;
      }
    }
    if (update.length > updateLimit) {
      const error = new Error("This draft exceeds the sync limit.");
      error.status = 413;
      throw error;
    }
    const {revision} = await request(itemId, encodeNoteUpdate(update));
    await outbox.acknowledge(itemId, batch.map(entry => entry.key), update, revision);
  }
}
