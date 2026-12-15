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

export function needsPdf(draft) {
  return draft.pdfUnavailable && !draft.pdf;
}

function recoverable(draft) {
  return draft.receipt && needsPdf(draft);
}

export async function listCaptures() {
  const drafts = await transaction("readonly", store => store.getAll());
  return {pending: drafts.filter(draft => !recoverable(draft)), recoveries: drafts.filter(recoverable)};
}

export async function pendingCaptures() {
  return (await listCaptures()).pending;
}

export function getCapture(scope, id) {
  return transaction("readonly", store => store.get([scope, id]));
}

const fullQueue = "The capture queue is full. Open connector settings to retry or discard pending captures.";

function fitsQueue(captures, draft) {
  const others = captures.filter(other => !recoverable(other) && (other.scope !== draft.scope || other.id !== draft.id));
  const pdfBytes = others.reduce((size, other) => size + (other.pdf?.data.size ?? 0), 0);
  return others.length < maxCaptures && pdfBytes + (draft.pdf?.data.size ?? 0) <= maxStoredPdfBytes;
}

export async function stageCapture(draft) {
  let full = false;
  await transaction("readwrite", store => {
    const captures = store.getAll();
    captures.onsuccess = () => {
      full = !fitsQueue(captures.result, draft);
      if (!full) store.add(draft);
    };
    return captures;
  });
  if (full) throw new Error(fullQueue);
  notify();
}

export async function rememberPdfRecovery(draft) {
  await transaction("readwrite", store => {
    const captures = store.getAll();
    captures.onsuccess = () => {
      const saved = captures.result.filter(recoverable);
      const retained = [];
      for (const recovery of saved) {
        if (recovery.scope === draft.scope && recovery.receipt.id === draft.receipt.id &&
            recovery.pdfNameHint === draft.pdfNameHint && recovery.id !== draft.id &&
            draft.recoverySource?.key && recovery.recoverySource?.key === draft.recoverySource.key) {
          store.delete([recovery.scope, recovery.id]);
        } else if (recovery.id !== draft.id || recovery.scope !== draft.scope) retained.push(recovery);
      }
      retained.push(draft);
      retained.sort((a, b) => a.createdAt - b.createdAt);
      store.put(draft);
      for (const expired of retained.slice(0, -maxCaptures)) store.delete([expired.scope, expired.id]);
    };
    return captures;
  });
  notify();
}

export async function storeCapturePdf(scope, id, pdf, {keepReferenceOnFullQueue = false} = {}) {
  let error, saved = false;
  await transaction("readwrite", store => {
    const captures = store.getAll();
    captures.onsuccess = () => {
      const draft = captures.result.find(candidate => candidate.scope === scope && candidate.id === id);
      if (!draft || !needsPdf(draft)) error = "This capture no longer needs a PDF.";
      else {
        const ready = {...draft, pdf, pdfUnavailable: false};
        saved = fitsQueue(captures.result, ready);
        if (saved) store.put(ready);
        else if (!keepReferenceOnFullQueue) error = fullQueue;
      }
    };
    return captures;
  });
  if (error) throw new Error(error);
  if (saved) notify();
}

export async function updateCapture(draft) {
  await transaction("readwrite", store => store.put(draft));
  notify();
}

export async function removeCapture(scope, id) {
  await transaction("readwrite", store => store.delete([scope, id]));
  notify();
}
