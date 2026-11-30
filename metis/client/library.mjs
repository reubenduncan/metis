import {sharedNote} from "./notes.mjs";
const el = id => document.getElementById(id);
let noteSession;
let session, selected, nextPage, pageRequest = 0, selection = 0, debounce, pendingSave;

async function api(path, options = {}) {
  const active = session;
  const response = await fetch(active.base + path, {...options, headers: {
    authorization: "Bearer " + active.token, "content-type": "application/json", ...options.headers
  }});
  if (active !== session) throw new Error("Library connection changed");
  if (!response.ok) throw new Error((await response.json()).error ?? "Request failed");
  return response;
}
async function json(path, options) { return (await api(path, options)).json(); }
function post(path, data) { return json(path, {method: "POST", body: JSON.stringify(data)}); }
function action(fn) {
  return async event => {
    event?.preventDefault();
    const active = session;
    try { await fn(event); }
    catch (error) { if (session === active) el("status").textContent = error.message; }
  };
}
function button(label, handler) {
  const li = document.createElement("li");
  const control = document.createElement("button");
  control.textContent = label;
  control.onclick = action(handler);
  li.append(control);
  return li;
}
async function browse(append = false) {
  const version = ++pageRequest;
  const params = new URLSearchParams({q: el("search").value});
  if (append && nextPage) params.set("after", nextPage);
  const result = await json("/items?" + params);
  if (version !== pageRequest) return;
  const list = el("items");
  if (!append) list.replaceChildren();
  for (const item of result.items) {
    const row = button(item.title, async () => {
      const ticket = ++selection;
      el("inspector").hidden = true;
      noteSession?.abort();
      const record = await json("/items/" + item.id);
      if (ticket === selection) inspect(record);
    });
    row.firstChild.dataset.id = item.id;
    list.append(row);
  }
  nextPage = result.next;
  el("more").hidden = !nextPage;
  el("status").textContent = list.children.length ? "" : "No matching references.";
}
function inspect(record) {
  noteSession?.abort();
  noteSession = new AbortController();
  const signal = noteSession.signal;
  el("notes").hidden = !record.revision;
  el("note").disabled = true;
  el("note").value = "";
  if (record.revision) {
    sharedNote({base: session.base, token: session.token, itemId: record.id,
      editor: el("note"), status: el("noteStatus"), signal}).then(() => {
      if (!signal.aborted) el("note").disabled = false;
    }).catch(() => {
      if (!signal.aborted) el("noteStatus").textContent = "Unable to open the local note.";
    });
  }
  selected = record;
  pendingSave = undefined;
  el("inspector").hidden = false;
  el("detail").textContent = record.data.title || "New reference";
  el("title").value = record.data.title;
  el("type").value = record.data.type;
  el("source").hidden = !record.revision;
  el("citation").textContent = "";
  el("files").replaceChildren();
  for (const file of record.data.attachments ?? []) {
    if (!file.sha256) continue;
    el("files").append(button(file.name ?? "Download attachment", async () => {
      const response = await api("/blobs/" + encodeURIComponent(file.sha256));
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name ?? "attachment";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }));
  }
  for (const node of el("items").querySelectorAll("button")) {
    node.setAttribute("aria-current", String(node.dataset.id === record.id));
  }
  el("title").focus();
}

el("connect").onsubmit = async event => {
  event.preventDefault();
  session = {base: "/v1/libraries/" + encodeURIComponent(el("scope").value.trim()), token: el("token").value};
  try {
    await browse();
    el("token").value = "";
    el("connection").hidden = true;
    el("workspace").hidden = false;
    el("disconnect").hidden = Boolean(window.metisDesktop);
    el("search").focus();
  } catch (error) { el("status").textContent = error.message; }
};
el("disconnect").onclick = () => location.reload();
el("search").oninput = () => {
  ++pageRequest;
  clearTimeout(debounce);
  debounce = setTimeout(action(() => browse()), 140);
};
el("more").onclick = action(() => browse(true));
el("new").onclick = () => {
  ++selection;
  inspect({id: crypto.randomUUID(), revision: 0, data: {title: "", type: "article-journal"}});
};
el("edit").onsubmit = action(async () => {
  const record = selected;
  const data = {...record.data, title: el("title").value.trim(), type: el("type").value.trim()};
  const body = JSON.stringify({baseRevision: record.revision, data});
  if (pendingSave?.body !== body) pendingSave = {body, key: crypto.randomUUID()};
  const receipt = await json("/items/" + record.id, {
    method: "PUT", headers: {"idempotency-key": pendingSave.key}, body
  });
  await browse();
  if (selected === record) {
    inspect({id: record.id, revision: receipt.revision, data});
    el("status").textContent = "Reference saved.";
  }
});
el("cite").onclick = action(async () => {
  const record = selected;
  const {styleVersion, localeVersion} = await json("/citations/styles");
  const transfer = await post("/citations/export", {version: 1, style: "apa", locale: "en-US", styleVersion,
    localeVersion, clusters: [{id: crypto.randomUUID(), references: [{id: record.id}]}]});
  const result = await post("/citations/render", transfer);
  if (selected === record) el("citation").textContent = [result.citations[0].text, ...result.bibliography].join("\n\n");
});

if (window.metisDesktop) {
  try {
    const credentials = await window.metisDesktop.session();
    el("scope").value = credentials.library;
    el("token").value = credentials.token;
    el("connect").requestSubmit();
  } catch { el("status").textContent = "Unable to open the desktop library."; }
}
