let database;
function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("metis-reference-edits", 1);
    request.onupgradeneeded = () => {
      const edits = request.result.createObjectStore("edits", {keyPath: ["scope", "id"]});
      edits.createIndex("scope", "scope");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

export async function editQueue(base, token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const scope = base + "/" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const db = await openDatabase();

  async function change(id, expected, edit) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("edits", "readwrite", {durability: "strict"});
      const store = tx.objectStore("edits");
      const key = [scope, id];
      const request = store.get(key);
      let updated = false;
      request.onsuccess = () => {
        const previous = request.result;
        if ((previous?.key ?? null) !== expected) return;
        if (!edit) store.delete(key);
        else if (edit.id === id) store.put({...edit, scope});
        else {
          store.add({...edit, scope});
          store.delete(key);
        }
        updated = true;
      };
      tx.oncomplete = () => resolve(updated);
      tx.onabort = () => reject(tx.error);
    });
  }

  function exclusive(id, run) {
    return navigator.locks ? navigator.locks.request("metis-edit:" + scope + "/" + id, run) : run();
  }
  function get(id) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("edits", "readonly");
      const request = tx.objectStore("edits").get([scope, id]);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  }

  return {
    get,
    list() {
      return new Promise((resolve, reject) => {
        const tx = db.transaction("edits", "readonly");
        const request = tx.objectStore("edits").index("scope").getAll(scope);
        tx.oncomplete = () => resolve(request.result.sort((a, b) => a.created - b.created));
        tx.onabort = () => reject(tx.error);
      });
    },
    stage: (edit, expected = null, previousId = edit.id) => exclusive(previousId, () => change(previousId, expected, edit)),
    remove: edit => exclusive(edit.id, () => change(edit.id, edit.key, null)),
    withPending(edit, retryBlocked, run) {
      return exclusive(edit.id, async () => {
        const pending = await get(edit.id);
        if (pending?.key !== edit.key || pending.conflict || (pending.error && !retryBlocked)) return;
        return run({
          retryAt: pending.retryAt,
          deferUntil: retryAt => change(edit.id, edit.key, {...pending, retryAt}),
          acknowledge: () => change(edit.id, edit.key, null),
          block: (error, conflict) => change(edit.id, edit.key, {...pending, error, conflict})
        });
      });
    }
  };
}
