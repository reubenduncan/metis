const maxCaptures = 16;
const maxStoredPdfBytes = 128 * 1024 * 1024;
export const captureChanges = "metis-connector-captures";

let database;
function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("metis-connector", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("captures", {keyPath: ["scope", "id"]});
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

async function transaction(mode, run) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("captures", mode, mode === "readwrite" ? {durability: "strict"} : undefined);
    const request = run(tx.objectStore("captures"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

function notify() {
  const changes = new BroadcastChannel(captureChanges);
  changes.postMessage(null);
  changes.close();
}

export function pendingCaptures() {
  return transaction("readonly", store => store.getAll());
}

export function getCapture(scope, id) {
  return transaction("readonly", store => store.get([scope, id]));
}

export async function stageCapture(draft) {
  let full = false;
  await transaction("readwrite", store => {
    const captures = store.getAll();
    captures.onsuccess = () => {
      const pdfBytes = captures.result.reduce((size, draft) => size + (draft.pdf?.data.size ?? 0), 0);
      full = captures.result.length >= maxCaptures || pdfBytes + (draft.pdf?.data.size ?? 0) > maxStoredPdfBytes;
      if (!full) store.add(draft);
    };
    return captures;
  });
  if (full) throw new Error("The capture queue is full. Open connector settings to retry or discard pending captures.");
  notify();
}

export async function updateCapture(draft) {
  await transaction("readwrite", store => store.put(draft));
  notify();
}

export async function removeCapture(scope, id) {
  await transaction("readwrite", store => store.delete([scope, id]));
  notify();
}
