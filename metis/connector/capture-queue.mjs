import {extension} from "./browser-api.mjs";
import {destination, request} from "./connection.mjs";
import {getCapture, needsPdf, pendingCaptures, rememberPdfRecovery, removeCapture, stageCapture, storeCapturePdf, updateCapture} from "./capture-store.mjs";
import {preparePdfAttachment} from "./pdf-file.mjs";

export const captureAlarm = "retry-metis-captures";
const retryDeadlinesKey = "captureRetryDeadlines";
const minRetryMs = 30_000;
const maxRetryMs = 30 * 60_000;

export async function captureDestination(connection) {
  const target = destination(connection);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target.token));
  const fingerprint = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  return {...target, scope: target.origin + "/" + target.library + "#" + fingerprint};
}

async function connectedDestination() {
  const {connection} = await extension.storage.local.get("connection");
  return connection ? captureDestination(connection) : null;
}

async function scheduleCaptureRetry(when) {
  if (!Number.isFinite(when)) return;
  await navigator.locks.request(captureAlarm, async () => {
    const alarm = await extension.alarms.get(captureAlarm);
    const scheduled = Math.max(when, Date.now() + minRetryMs);
    if (!alarm || alarm.scheduledTime > scheduled) await extension.alarms.create(captureAlarm, {when: scheduled});
  });
}

function retryable(error) {
  return error instanceof TypeError || error.name === "TimeoutError" ||
    [408, 425, 429].includes(error.status) || (error.status >= 500 && error.status < 600);
}

function retryAfter(error) {
  if (!error.retryAfter) return 0;
  const delay = /^\d+$/.test(error.retryAfter) ? Number(error.retryAfter) * 1000 : Date.parse(error.retryAfter) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

function libraryKey(scope) { return scope.split("#", 1)[0]; }

async function serverRetryAt(scope, captures = pendingCaptures()) {
  const key = libraryKey(scope);
  const [settings, drafts] = await Promise.all([extension.storage.local.get(retryDeadlinesKey), captures]);
  // Older drafts stored the server deadline on the individual capture.
  return drafts.reduce((latest, draft) => libraryKey(draft.scope) === key ? Math.max(latest, draft.serverRetryAt ?? 0) : latest,
    settings[retryDeadlinesKey]?.[key] ?? 0);
}

async function deferLibrary(scope, until) {
  const key = libraryKey(scope);
  return navigator.locks.request(retryDeadlinesKey, async () => {
    const settings = await extension.storage.local.get(retryDeadlinesKey);
    const now = Date.now();
    const deadlines = Object.fromEntries(Object.entries(settings[retryDeadlinesKey] ?? {}).filter(([, at]) => at > now));
    const deadline = Math.max(until, deadlines[key] ?? 0);
    deadlines[key] = deadline;
    await extension.storage.local.set({[retryDeadlinesKey]: deadlines});
    return deadline;
  });
}

async function send(draft, target, path, options, {isReceipt, restoreReceipt = value => value, timeout}) {
  const key = options.headers["idempotency-key"];
  const mayHaveCommitted = !draft.receiptTracking || draft.sentKey === key;

  async function ready() {
    if ((await connectedDestination())?.scope !== target.scope) return false;
    const deadline = await serverRetryAt(target.scope);
    if (deadline > Date.now()) {
      const error = new Error("Metis asked this library to wait before retrying.");
      error.status = 429;
      error.serverRetryAt = deadline;
      throw error;
    }
    return true;
  }

  function checked(receipt) {
    if (!isReceipt(receipt)) {
      const error = new Error("Metis did not return a capture receipt.");
      error.status = 502;
      throw error;
    }
    return receipt;
  }

  async function submit(lookup) {
    try {
      if (lookup) {
        if (!await ready()) return;
        const saved = await request(target, "/receipts/" + key).catch(error => {
          // Older gateways rejected receipt reads before reaching their route table.
          const olderGateway = error.status === 403 && error.message === "This credential is limited to browser capture";
          if (error.status !== 404 && !olderGateway) throw error;
        });
        if (saved !== undefined) return checked(restoreReceipt(saved));
      }
      // Record the attempt before sending bytes so a browser shutdown cannot lose the need to check its receipt.
      if (draft.sentKey !== key) {
        Object.assign(draft, {receiptTracking: true, sentKey: key});
        await updateCapture(draft);
      }
      if (!await ready()) return;
      return checked(await request(target, path, options, timeout));
    } catch (error) {
      const delay = retryAfter(error);
      if (delay > 0 && retryable(error)) {
        const at = Date.now() + delay;
        error.serverRetryAt = await deferLibrary(target.scope, at).catch(() => at);
      }
      throw error;
    }
  }
  try { return await submit(mayHaveCommitted); }
  catch (error) {
    const delay = error.serverRetryAt ? Math.max(0, error.serverRetryAt - Date.now()) : error.retryAfter ? retryAfter(error) : 300;
    if (!retryable(error) || delay > 1000) throw error;
    await new Promise(resolve => setTimeout(resolve, delay));
    return submit(true);
  }
}

function restorePdfReceipt(receipt, captureId) {
  // The change feed records the edited item. The upload endpoint projects that change onto the original capture.
  if (receipt?.id === captureId && Number.isSafeInteger(receipt.retainedRevision) && typeof receipt.duplicateOf === "string") {
    return {...receipt, revision: receipt.retainedRevision, attachmentItem: receipt.duplicateOf};
  }
  if (typeof receipt?.id === "string" && receipt.id !== captureId) {
    return {...receipt, id: captureId, attachmentItem: receipt.id};
  }
  return receipt;
}

function captureLock(scope, id, run) {
  return navigator.locks.request("metis-capture/" + scope + "/" + id, run);
}

function queued(draft) {
  return {queued: true, blocked: draft.blocked === true, pdf: draft.pdf ? "queued" : draft.pdfUnavailable ? "unavailable" : undefined};
}

export function queueCapture(draft, {translate, downloadPdf} = {}) {
  const {scope, id} = draft;
  const tracked = {...draft, receiptTracking: true};
  return captureLock(scope, id, async () => {
    await scheduleCaptureRetry(Date.now() + 60_000);
    // Preserve the page metadata if the browser closes while an enrichment request is in flight.
    await stageCapture(tracked);
    const translated = translate && await translate();
    if (translated) {
      const {reference, pdfUnavailable, pdfNameHint, recoverySource} = translated;
      await updateCapture({...tracked, reference, pdfUnavailable, pdfNameHint, recoverySource});
    }
    const fetchPdf = translated ? translated.downloadPdf : downloadPdf;
    const pdf = fetchPdf && await fetchPdf().catch(() => null);
    if (pdf) await storeCapturePdf(scope, id, pdf, {keepReferenceOnFullQueue: true});
    return deliverStagedCapture(scope, id, false);
  });
}

export async function stagePdfForCapture(scope, id, file) {
  const pdf = await preparePdfAttachment(file);
  return captureLock(scope, id, async () => {
    if ((await connectedDestination())?.scope !== scope) throw new Error("Reconnect to the original library to attach this PDF.");
    await scheduleCaptureRetry(Date.now() + 60_000);
    await storeCapturePdf(scope, id, pdf);
  });
}

export function deliverCapture(scope, id, {force = false} = {}) {
  return captureLock(scope, id, () => deliverStagedCapture(scope, id, force));
}

async function deliverStagedCapture(scope, id, force) {
  const draft = await getCapture(scope, id);
  if (!draft) return {};
  if (draft.receipt && needsPdf(draft)) return {...draft.receipt, pdf: "unavailable"};
  if (!force && (draft.blocked || (draft.retryAt ?? 0) > Date.now())) return queued(draft);
  let target = await connectedDestination();
  if (target?.scope !== scope) return queued(draft);
  const deadline = await serverRetryAt(scope);
  if (deadline > Date.now()) {
    await scheduleCaptureRetry(deadline);
    return queued(draft);
  }
  await scheduleCaptureRetry(Date.now() + 60_000);
  let result = draft.receipt;
  let failure;
  if (!result) {
    try {
      result = await send(draft, target, "/capture", {method: "POST", headers: {
        "content-type": "application/json", "idempotency-key": id
      }, body: JSON.stringify(draft.reference)}, {
        isReceipt: receipt => typeof receipt?.id === "string" && typeof receipt.created === "boolean"
      });
    } catch (error) { failure = error; }
    if (!result && !failure) return queued(draft);
    if (result) {
      Object.assign(draft, {receipt: result, attempts: 0, retryAt: 0, serverRetryAt: 0, blocked: false, error: undefined});
      if (draft.pdf) await updateCapture(draft);
    }
  }
  if (result && draft.pdf) {
    target = await connectedDestination();
    if (target?.scope !== scope) return queued(draft);
    const {key, sha256, name, data} = draft.pdf;
    try {
      const attached = await send(draft, target, "/capture/" + id + "/pdf/" + sha256, {method: "PUT", headers: {
        "content-type": "application/pdf", "x-metis-filename": encodeURIComponent(name), "idempotency-key": key
      }, body: data}, {
        isReceipt: receipt => receipt?.id === result.id && receipt.sha256 === sha256 && typeof receipt.attached === "boolean",
        restoreReceipt: receipt => restorePdfReceipt(receipt, result.id),
        timeout: 25_000
      });
      if (!attached) return queued(draft);
      result = {...result, revision: attached.revision, cursor: attached.cursor, pdf: attached.attached ? "attached" : "existing",
        sha256, ...(attached.attachmentItem && {attachmentItem: attached.attachmentItem})};
    } catch (error) { failure = error; }
  }
  if (!failure) {
    if (needsPdf(draft)) {
      await rememberPdfRecovery(draft);
      return {...result, pdf: "unavailable"};
    }
    await removeCapture(scope, id);
    return result;
  }
  draft.error = failure.status ? failure.message : "Metis could not be reached. Waiting to retry.";
  draft.blocked = !retryable(failure);
  draft.attempts = (draft.attempts ?? 0) + 1;
  const now = Date.now();
  draft.serverRetryAt = failure.serverRetryAt ?? now + retryAfter(failure);
  draft.retryAt = Math.max(draft.serverRetryAt, now + Math.min(maxRetryMs, minRetryMs * 2 ** (draft.attempts - 1)));
  await updateCapture(draft);
  if (!draft.blocked) await scheduleCaptureRetry(draft.retryAt);
  return queued(draft);
}

export async function retryCaptures(force = false, scope) {
  const target = await connectedDestination();
  if (!target || (scope !== undefined && target.scope !== scope)) return;
  const drafts = await pendingCaptures();
  const captures = drafts.filter(draft => draft.scope === target.scope)
    .sort((a, b) => a.createdAt - b.createdAt);
  if (!captures.length) return;
  const deadline = await serverRetryAt(target.scope, drafts);
  if (deadline > Date.now()) {
    await scheduleCaptureRetry(deadline);
    return;
  }
  let next = Infinity;
  for (const draft of captures) {
    if (draft.blocked && !force) continue;
    const now = Date.now();
    const due = Math.max(draft.serverRetryAt ?? 0, force ? 0 : draft.retryAt ?? 0);
    if (due > now) next = Math.min(next, due);
    else {
      const result = await deliverCapture(draft.scope, draft.id, {force});
      if (result.queued && !result.blocked) {
        // Let the service recover before draining other captures for this connection.
        if (captures.some(other => other.id !== draft.id && !other.blocked)) next = Math.min(next, now + minRetryMs);
        break;
      }
    }
  }
  await scheduleCaptureRetry(next);
}

export function discardCapture(scope, id) {
  return captureLock(scope, id, () => removeCapture(scope, id));
}
