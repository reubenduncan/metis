import {destination, request} from "./connection.mjs";
import {extension} from "./browser-api.mjs";
import {captureDestination, stagePdfForCapture} from "./capture-queue.mjs";
import {captureChanges, listCaptures, needsPdf, pendingCaptures} from "./capture-store.mjs";

const el = id => document.getElementById(id);
const status = el("status");
const form = document.querySelector("form");
let {connection} = await extension.storage.local.get("connection");
const captureStatus = el("capture-status");
const retry = el("retry");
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
    label.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "capture-actions";
    if (needsPdf(draft)) actions.append(pdfPicker(draft, connected));
    const discard = document.createElement("button");
    discard.type = "button";
    discard.textContent = recovery ? "Dismiss" : "Discard";
    discard.dataset.capture = draft.id;
    discard.setAttribute("aria-label", (recovery ? "Dismiss the PDF request for " : "Discard ") + title);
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

function pdfPicker(draft, connected) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".pdf,application/pdf";
  input.hidden = true;
  input.setAttribute("aria-label", "Saved PDF for " + draft.reference.title);
  const choose = document.createElement("button");
  choose.type = "button";
  choose.textContent = "Choose PDF";
  choose.setAttribute("aria-label", "Choose PDF for " + draft.reference.title);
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
  if (area === "local" && changes.connection) refreshCaptures();
});
retry.onclick = async () => {
  retrying = true;
  retry.disabled = true;
  captureStatus.textContent = "Retrying pending captures…";
  try {
    await captureCommand({type: "retry-captures"});
    const {connection: selected} = await extension.storage.local.get("connection");
    const target = selected && await captureDestination(selected);
    const pending = (await pendingCaptures()).some(draft => draft.scope === target?.scope);
    captureStatus.textContent = pending ? "This connection still has pending captures." : "Pending captures synced.";
  } catch (error) {
    captureStatus.textContent = error.message;
  } finally {
    retrying = false;
    refreshCaptures();
  }
};
refreshCaptures();

function hostPermission(config) {
  const url = config && new URL(config.origin);
  return url?.protocol === "https:" ? "https://" + url.hostname + "/*" : null;
}
if (connection) {
  el("origin").value = connection.origin;
  el("library").value = connection.library;
  el("disconnect").hidden = false;
  status.textContent = "Connected. Use the toolbar button on a web page to capture it.";
}

form.onsubmit = async event => {
  event.preventDefault();
  const submit = form.querySelector("button");
  submit.disabled = true;
  let proposedHost;
  try {
    const config = destination({origin: el("origin").value, library: el("library").value, token: el("token").value});
    proposedHost = hostPermission(config);
    if (proposedHost && !await extension.permissions.request({origins: [proposedHost]})) {
      throw new Error("Browser permission for the selected origin was declined.");
    }
    const actor = await request(config, "/session");
    if (actor.role !== "capture") throw new Error("Use a Browser capture credential from Team access.");
    config.zoteroTranslation = actor.zoteroTranslation === true;
    await extension.storage.local.set({connection: config});
    const oldHost = hostPermission(connection);
    connection = config;
    if (oldHost && oldHost !== proposedHost) await extension.permissions.remove({origins: [oldHost]});
    el("token").value = "";
    el("disconnect").hidden = false;
    status.textContent = "Connected. Use the toolbar button on a web page to capture it.";
  } catch (error) {
    if (proposedHost && proposedHost !== hostPermission(connection)) {
      await extension.permissions.remove({origins: [proposedHost]}).catch(() => {});
    }
    status.textContent = error.message;
  }
  finally { submit.disabled = false; }
};
el("disconnect").onclick = async () => {
  await extension.storage.local.remove("connection");
  const oldHost = hostPermission(connection);
  if (oldHost) await extension.permissions.remove({origins: [oldHost]});
  connection = null;
  el("token").value = "";
  el("disconnect").hidden = true;
  status.textContent = "Disconnected";
};
