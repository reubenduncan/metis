import * as Y from "yjs";

const encode = bytes => {
  const pieces = [];
  for (let i = 0; i < bytes.length; i += 16000) pieces.push(String.fromCharCode(...bytes.subarray(i, i + 16000)));
  return btoa(pieces.join(""));
};
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
let database;
function localDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open("metis-shared-notes", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("notes");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return database;
}
async function localState(key, update) {
  const db = await localDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("notes", update ? "readwrite" : "readonly");
    const store = tx.objectStore("notes");
    const request = store.get(key);
    let merged;
    request.onsuccess = () => {
      merged = request.result;
      if (update) {
        merged = merged ? Y.mergeUpdates([merged, update]) : update;
        store.put(merged, key);
      }
    };
    tx.oncomplete = () => resolve(merged);
    tx.onabort = () => reject(tx.error);
  });
}

export async function sharedNote({base, token, itemId, editor, status, signal}) {
  const doc = new Y.Doc();
  const body = doc.getText("body");
  const endpoint = base + "/notes/" + itemId;
  const principal = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const key = endpoint + "/" + encode(new Uint8Array(principal));
  let socket, timer, stopped = false, ready = false, inflight = false;
  let remoteVector, chain = Promise.resolve();
  const cached = await localState(key);
  if (signal.aborted) { doc.destroy(); return; }
  if (cached) Y.applyUpdate(doc, cached);
  editor.value = body.toString();
  function message(text) { if (!stopped) status.textContent = text; }
  function refreshEditor() {
    const value = body.toString();
    if (editor.value === value || stopped) return;
    const {selectionStart, selectionEnd} = editor;
    editor.value = value;
    editor.setSelectionRange(Math.min(selectionStart, value.length), Math.min(selectionEnd, value.length));
  }
  function send() {
    if (!ready || !remoteVector || inflight || socket.readyState !== WebSocket.OPEN) return;
    const update = Y.encodeStateAsUpdate(doc, remoteVector);
    // Empty Yjs v1 updates contain no structs and no delete sets. Delete sets
    // may be repeated on reconnect; send once per local change or new session.
    if (update.length === 2 && update[0] === 0 && update[1] === 0) return;
    if (update.length > 256 * 1024) { message("Local changes exceed the sync limit."); return; }
    inflight = true;
    socket.send(JSON.stringify({type: "update", update: encode(update)}));
  }
  doc.on("update", (update, origin) => {
    refreshEditor();
    chain = chain.then(() => localState(key, update)).then(() => {
      if (stopped) return;
      if (origin === "edit") {
        message(ready ? "Syncing note…" : "Saved on this device");
        if (inflight) changedWhileSending = true;
        else send();
      }
    }).catch(() => message("Device storage unavailable. Keep this note open."));
  });
  let changedWhileSending = false;
  function input() {
    const previous = body.toString(), value = editor.value;
    let start = 0, end = 0;
    while (start < previous.length && start < value.length && previous[start] === value[start]) start++;
    while (end < previous.length - start && end < value.length - start &&
           previous[previous.length - 1 - end] === value[value.length - 1 - end]) end++;
    doc.transact(() => {
      const remove = previous.length - end - start;
      if (remove) body.delete(start, remove);
      const insert = value.slice(start, value.length - end);
      if (insert) body.insert(start, insert);
    }, "edit");
  }
  editor.addEventListener("input", input);
  function connect() {
    if (stopped) return;
    ready = false;
    inflight = false;
    changedWhileSending = false;
    remoteVector = null;
    const url = new URL(endpoint, location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url);
    socket.onopen = () => socket.send(JSON.stringify({type: "auth", token}));
    socket.onmessage = event => {
      if (stopped) return;
      const frame = JSON.parse(event.data);
      if (frame.type === "snapshot") {
        const update = decode(frame.snapshot);
        remoteVector = Y.encodeStateVectorFromUpdate(update);
        Y.applyUpdate(doc, update, "remote");
        if (!ready) {
          ready = true;
          message("Connected");
          send();
        }
      } else if (frame.type === "ack") {
        inflight = false;
        message("Note synced");
        if (changedWhileSending) { changedWhileSending = false; send(); }
      }
    };
    socket.onclose = event => {
      ready = false;
      if (stopped) return;
      if (event.code === 1008) { message("Sync rejected. Local edits are retained."); return; }
      message("Offline · saved edits stay on this device");
      timer = setTimeout(connect, 1200);
    };
  }
  message("Connecting…");
  connect();
  signal.addEventListener("abort", () => {
    stopped = true;
    clearTimeout(timer);
    editor.removeEventListener("input", input);
    if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
    else socket.close();
    doc.destroy();
  }, {once: true});
}
