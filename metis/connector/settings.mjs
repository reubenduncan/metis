import {destination, request} from "./connection.mjs";
import {extension} from "./browser-api.mjs";
import {captureDestination, stagePdfForCapture} from "./capture-queue.mjs";
import {captureChanges, listCaptures, needsPdf, pendingCaptures} from "./capture-store.mjs";

const el = id => document.getElementById(id);
const status = el("status");
const form = document.querySelector("form");
const submit = form.querySelector("button");
const disconnect = el("disconnect");
const connectionLock = "metis-connector-connection";
const connectionChanged = "The active connection changed in another settings tab.";
let connection, editing = false, connectionVersion = 0;
const captureStatus = el("capture-status");
const retry = el("retry");
const captureTime = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "medium"});
let rendering = 0, retrying = false;

async function renderCaptures() {
  const version = ++rendering;
  const [{connection: selected}, {pending, recoveries}] = await Promise.all([extension.storage.local.get("connection"), listCaptures()]);
  const target = selected && await captureDestination(selected);
  if (version !== rendering) return;
  const focused = document.activeElement.dataset?.capture;
  function captureRow(draft, recovery = false) {
    const row = document.createElement("li");
    const label = document.createElement("span");
    const detail = document.createElement("small");
    const title = draft.reference.title;
    const connected = draft.scope === target?.scope;
    const progress = recovery ? "Reference saved without a PDF"
      : draft.receipt ? "Reference saved, PDF pending" : draft.pdf ? "Reference and PDF queued" : "Reference queued";
    const parked = connected ? "" : " · Waiting for its original connection (" + draft.scope.split("#")[0] + ")";
    const filename = needsPdf(draft) && draft.pdfNameHint ? " · " + draft.pdfNameHint : "";
    detail.textContent = progress + filename + parked + (draft.error ? " · " + draft.error : "");
    detail.id = "capture-detail-" + draft.id;
    if (needsPdf(draft)) {
      const source = draft.recoverySource?.page;
      if (source) detail.append(" · " + source);
      if (Number.isFinite(draft.createdAt)) {
        const captured = new Date(draft.createdAt);
        const time = document.createElement("time");
        time.dateTime = captured.toISOString();
        time.textContent = captureTime.format(captured);
        detail.append(" · ", time);
      }
    }
    label.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "capture-actions";
    if (needsPdf(draft)) actions.append(pdfPicker(draft, connected, detail.id));
    const discard = document.createElement("button");
    discard.type = "button";
    discard.textContent = recovery ? "Dismiss" : "Discard";
    discard.dataset.capture = draft.id;
    discard.setAttribute("aria-label", (recovery ? "Dismiss the PDF request for " : "Discard ") + title);
    discard.setAttribute("aria-describedby", detail.id);
    discard.onclick = async () => {
      if (!window.confirm(recovery ? "Dismiss the PDF request for “" + title + "”?" :
        "Discard the pending capture of “" + title + "” from this browser?")) return;
      discard.disabled = true;
      try {
        await captureCommand({type: "discard-capture", scope: draft.scope, id: draft.id});
        captureStatus.textContent = recovery ? "PDF request dismissed." : "Pending capture discarded.";
        await renderCaptures();
      } catch (error) {
        captureStatus.textContent = error.message;
      } finally { discard.disabled = false; }
    };
    actions.append(discard);
    row.append(label, actions);
    return row;
  }
  el("captures").replaceChildren(...pending.sort((a, b) => a.createdAt - b.createdAt).map(draft => captureRow(draft)));
  el("pdf-recoveries").replaceChildren(...recoveries.sort((a, b) => b.createdAt - a.createdAt).map(draft => captureRow(draft, true)));
  el("pending").hidden = pending.length === 0;
  el("recoverable-pdfs").hidden = recoveries.length === 0;
  retry.disabled = retrying || !pending.some(draft => draft.scope === target?.scope);
  if (focused) Array.from(document.querySelectorAll("button[data-capture]")).find(button => button.dataset.capture === focused)?.focus();
}

function pdfPicker(draft, connected, description) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".pdf,application/pdf";
  input.hidden = true;
  input.setAttribute("aria-label", "Saved PDF for " + draft.reference.title);
  input.setAttribute("aria-describedby", description);
  const choose = document.createElement("button");
  choose.type = "button";
  choose.textContent = "Choose PDF";
  choose.setAttribute("aria-label", "Choose PDF for " + draft.reference.title);
  choose.setAttribute("aria-describedby", description);
  choose.dataset.capture = draft.id + "-pdf";
  choose.disabled = !connected;
  choose.onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    choose.disabled = true;
    let staged = false;
    try {
      await stagePdfForCapture(draft.scope, draft.id, file);
      staged = true;
      captureStatus.textContent = "PDF queued for Metis.";
      const result = await captureCommand({type: "deliver-capture", scope: draft.scope, id: draft.id});
      if (result?.pdf === "attached" || result?.pdf === "existing") captureStatus.textContent = "PDF attached in Metis.";
      else if (result?.blocked) captureStatus.textContent = "PDF queued. Review the capture to resolve the upload error.";
    } catch (error) {
      captureStatus.textContent = staged ? "PDF queued. " + error.message : error.message;
    } finally {
      choose.disabled = !connected;
      refreshCaptures();
    }
  };
  const picker = document.createElement("div");
  picker.append(choose, input);
  return picker;
}

async function captureCommand(message) {
  const result = await extension.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error ?? "Could not contact the connector.");
  return result.result;
}

function refreshCaptures() {
  renderCaptures().catch(error => { captureStatus.textContent = error.message; });
}

const changes = new BroadcastChannel(captureChanges);
changes.onmessage = refreshCaptures;
extension.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.connection) {
    connectionVersion++;
    showConnection(changes.connection.newValue);
    refreshCaptures();
  }
});
retry.onclick = async () => {
  const expected = connection;
  if (!expected || retrying) return;
  retrying = true;
  retry.disabled = true;
  captureStatus.textContent = "Retrying pending captures…";
  try {
    const {scope} = await captureDestination(expected);
    await captureCommand({type: "retry-captures", scope});
    const {connection: selected} = await extension.storage.local.get("connection");
    if (sameConnection(expected, selected)) {
      const pending = (await pendingCaptures()).some(draft => draft.scope === scope);
      captureStatus.textContent = pending ? "This connection still has pending captures." : "Pending captures synced.";
    } else captureStatus.textContent = "The active library changed during retry.";
  } catch (error) {
    captureStatus.textContent = error.message;
  } finally {
    retrying = false;
    refreshCaptures();
  }
};
function hostPermission(config) {
  const url = config && new URL(config.origin);
  return url?.protocol === "https:" ? "https://" + url.hostname + "/*" : null;
}

function describeConnection() {
  const description = el("active-connection");
  const differs = editing && connection && (el("origin").value !== connection.origin || el("library").value !== connection.library);
  description.hidden = !differs;
  description.textContent = differs ? "Active library " + connection.library + " at " + connection.origin : "";
}

function showConnection(next) {
  connection = next;
  if (!editing && connection) {
    el("origin").value = connection.origin;
    el("library").value = connection.library;
  }
  disconnect.hidden = !connection;
  describeConnection();
  status.textContent = connection ? "Connected. Use the toolbar button on a web page to capture it." : "Disconnected";
}

async function refreshConnection() {
  const observed = connectionVersion;
  const {connection: selected} = await extension.storage.local.get("connection");
  showConnection(connectionVersion === observed ? selected : connection);
}

function sameConnection(left, right) {
  if (left?.generation || right?.generation) return left?.generation === right?.generation;
  // Connections saved by an older connector have no generation.
  return left?.origin === right?.origin && left?.library === right?.library && left?.token === right?.token;
}

function changeConnection(expected, next) {
  return navigator.locks.request(connectionLock, async () => {
    const {connection: current} = await extension.storage.local.get("connection");
    if (!sameConnection(expected, current)) throw new Error(connectionChanged);
    const host = hostPermission(next), previous = hostPermission(current);
    if (host && !await extension.permissions.contains({origins: [host]})) {
      throw new Error("Connect again to grant browser permission for the selected origin.");
    }
    if (next) await extension.storage.local.set({connection: next});
    else await extension.storage.local.remove("connection");
    if (previous && previous !== host) await extension.permissions.remove({origins: [previous]}).catch(() => {});
  });
}

function releaseUnusedPermission(host) {
  return navigator.locks.request(connectionLock, async () => {
    const {connection: current} = await extension.storage.local.get("connection");
    if (host !== hostPermission(current)) await extension.permissions.remove({origins: [host]});
  });
}

function setBusy(busy) {
  submit.disabled = disconnect.disabled = busy;
}

form.addEventListener("input", () => { editing = true; describeConnection(); });
await refreshConnection();
refreshCaptures();

form.onsubmit = async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const expected = connection;
  setBusy(true);
  let grantedHost;
  try {
    const config = destination({origin: el("origin").value, library: el("library").value, token: el("token").value});
    const host = hostPermission(config);
    if (host) {
      if (!await extension.permissions.request({origins: [host]})) throw new Error("Browser permission for the selected origin was declined.");
      grantedHost = host;
    }
    const actor = await request(config, "/session");
    if (actor.role !== "capture") throw new Error("Use a Browser capture credential from Team access.");
    await changeConnection(expected, {...config, zoteroTranslation: actor.zoteroTranslation === true, generation: crypto.randomUUID()});
    editing = false;
    el("token").value = "";
    await refreshConnection();
  } catch (error) {
    if (grantedHost) await releaseUnusedPermission(grantedHost).catch(() => {});
    status.textContent = error.message;
  } finally {
    setBusy(false);
  }
};
disconnect.onclick = async () => {
  const expected = connection;
  if (!expected || disconnect.disabled) return;
  setBusy(true);
  try {
    await changeConnection(expected);
    editing = false;
    el("token").value = "";
    await refreshConnection();
  } catch (error) { status.textContent = error.message; }
  finally { setBusy(false); }
};
