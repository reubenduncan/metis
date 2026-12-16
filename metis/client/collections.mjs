import {collectionDrafts} from "./collection-drafts.mjs";
import {draftSignInStatus, temporaryDraftError} from "./draft-replay.mjs";

const el = id => document.getElementById(id);
const writable = active => ["owner", "editor"].includes(active?.actor?.role);
const collectionPath = (id, item) => "/collections/" + id + (item ? "/items/" + item : "");

export function collectionControls({json, browse, session, reference, pendingReference, download}) {
  let serverEntries = new Map();
  let entries = new Map();
  let names = new Map();
  let pending = [], pendingCollections = new Map(), draftSignature;
  let collectionRequest = 0, projectionRequest = 0;
  let request = 0, draft, formEntry, writing = false, membershipRef, membershipSignature;

  function options(select, placeholder, omitted = new Set()) {
    const previous = select.value;
    select.replaceChildren(new Option(placeholder, ""));
    for (const [id, name] of names) {
      if (!omitted.has(id)) select.add(new Option(name, id));
    }
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  }

  function reset() {
    collectionRequest++;
    projectionRequest++;
    request++;
    serverEntries = new Map();
    entries = new Map();
    names = new Map();
    pending = [];
    pendingCollections = new Map();
    draft = formEntry = draftSignature = membershipRef = membershipSignature = undefined;
    el("queuedCollections").hidden = true;
    el("manageCollections").hidden = true;
    options(el("collectionFilter"), "All references");
    options(el("collectionRecord"), "New collection");
    if (el("collectionDialog").open) el("collectionDialog").close();
  }

  async function load() {
    const current = ++collectionRequest;
    const active = session();
    let all = [], next;
    try {
      do {
        const page = await json("/collections" + (next ? "?after=" + encodeURIComponent(next) : ""));
        if (current !== collectionRequest) return;
        all = all.concat(page.collections);
        next = page.next;
      } while (next);
      serverEntries = new Map(all.map(entry => [entry.id, entry]));
    } catch (error) {
      if (current !== collectionRequest) return;
      if (!active.collections || !temporaryDraftError(error)) throw error;
    }
    await project(active);
  }

  async function project(active = session()) {
    const current = ++projectionRequest;
    const drafts = await active?.collections?.list() ?? [];
    if (active !== session() || current !== projectionRequest) return;
    pending = drafts;
    pendingCollections = new Map(drafts.filter(entry => !entry.item).map(entry => [entry.collection, entry]));
    entries = new Map(serverEntries);
    for (const entry of pendingCollections.values()) {
      if (entry.error) continue;
      if (entry.method === "DELETE") entries.delete(entry.collection);
      else entries.set(entry.collection, {id: entry.collection, name: entry.body.name,
        parent: entry.body.parent, revision: entry.body.baseRevision});
    }
    function path(entry) {
      const result = [entry.name];
      const visited = new Set([entry.id]);
      let parent = entries.get(entry.parent);
      while (parent && !visited.has(parent.id)) {
        visited.add(parent.id);
        result.unshift(parent.name);
        parent = entries.get(parent.parent);
      }
      return result.join(" › ");
    }
    names = new Map([...entries.values()].map(entry => [entry.id, path(entry)]).sort((a, b) => a[1].localeCompare(b[1])));
    options(el("collectionFilter"), "All references");
    options(el("collectionRecord"), "New collection");
    el("manageCollections").hidden = !writable(active);
    updateAvailability();
    renderDrafts(active);
  }

  async function prepare(active, identity, references) {
    active.collections = await collectionDrafts(active.base, identity, {references, signal: active.notesController.signal,
      resumeAfterSignIn: active.resumeDraftsAfterSignIn,
      async send(entry) {
        const signal = AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)]);
        signal.throwIfAborted();
        const receipt = await operation(collectionPath(entry.collection, entry.item), entry.method, entry.body, entry.key, signal);
        if (active !== session() || entry.item) return;
        if (receipt.revision < (serverEntries.get(receipt.id)?.revision ?? 0)) return;
        collectionRequest++;
        if (receipt.deleted) serverEntries.delete(receipt.id);
        else serverEntries.set(receipt.id, receipt);
      },
      changed(entry) {
        if (active === session()) void refreshDrafts(active, entry).catch(() => {});
      }
    });
  }

  async function refreshDrafts(active, entry) {
    if (active !== session()) return;
    const filter = el("collectionFilter").value;
    await project(active);
    if (active !== session() || !writable(active) || active.collections?.needsSignIn()) return;
    // The server's change feed also refreshes memberships committed by other editors.
    void memberships(reference()).catch(() => {});
    if (filter && (filter !== el("collectionFilter").value || filter === entry?.collection)) {
      void browse(false, true).catch(() => {});
    }
  }

  function renderDrafts(active) {
    const needsSignIn = active.collections?.needsSignIn();
    const canWrite = writable(active) && !needsSignIn;
    const signature = JSON.stringify([canWrite, needsSignIn, pending.map(({key, error, conflict}) => [key, error, conflict]), [...names]]);
    if (signature === draftSignature) return;
    draftSignature = signature;
    el("queuedCollections").hidden = !pending.length;
    el("syncCollections").hidden = !canWrite;
    const parentName = id => id ? names.get(id) ?? id : "No parent";
    el("collectionQueue").replaceChildren(...pending.map(entry => {
      const row = document.createElement("li");
      const label = document.createElement("span");
      const state = entry.conflict ? "Needs review" : entry.error ? "Sync blocked" : needsSignIn ? draftSignInStatus : "Waiting to sync";
      label.textContent = entry.label + " · " + state;
      row.append(label);
      const describe = text => {
        const detail = document.createElement("p");
        detail.textContent = text;
        row.append(detail);
      };
      const control = (label, run) => {
        const button = document.createElement("button");
        button.textContent = label;
        button.onclick = statusAction("status", run);
        row.append(button);
      };
      const current = entry.conflict?.current;
      if (entry.conflict) {
        if (current) {
          describe("Server collection: " + current.name + " · " + parentName(current.parent));
          if (entry.method === "PUT") describe("Pending collection: " + entry.body.name + " · " + parentName(entry.body.parent));
          if (canWrite && entry.original) control(entry.method === "DELETE" ? "Apply my deletion" : "Apply my changes", () => active.collections.apply(entry));
        } else describe("The collection is no longer available on the server.");
      } else if (entry.error) {
        describe(entry.error);
        if (canWrite) control("Retry this change", () => active.collections.retry(entry));
      }
      control("Download collection draft", () => {
        const {collection, item, method, body} = entry;
        download(JSON.stringify({collection, item, method, body}, null, 2), "application/json", "metis-collection-" + entry.id.replace("/", "-") + ".json");
      });
      control(current ? "Keep server version" : "Discard collection draft", () => {
        if (current || confirm("Discard this pending collection change?")) return active.collections.discard(entry);
      });
      return row;
    }));
  }

  function updateAvailability() {
    const id = el("collectionRecord").value;
    const blocked = pendingCollections.has(id);
    el("collectionForm").querySelector("button").disabled = writing || blocked;
    el("deleteCollection").hidden = !entries.has(id);
    el("deleteCollection").disabled = writing || blocked;
  }

  function updateForm() {
    const entry = entries.get(el("collectionRecord").value);
    formEntry = entry;
    el("collectionName").value = entry?.name ?? "";
    options(el("collectionParent"), "No parent", new Set([entry?.id]));
    el("collectionParent").value = entry?.parent ?? "";
    updateAvailability();
  }

  function operation(path, method, data, key = crypto.randomUUID(), signal) {
    return json(path, {method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: {"idempotency-key": key}, signal});
  }

  async function memberships(record) {
    const current = ++request;
    const active = session();
    const available = record?.revision || pendingReference(record?.id);
    const list = el("collectionMemberships");
    if (membershipRef !== record?.id || !available || !entries.size) {
      membershipRef = record?.id;
      membershipSignature = undefined;
      list.replaceChildren();
      el("itemCollections").hidden = true;
    }
    if (!available || !entries.size || !active?.actor) return;
    let saved = [];
    if (record.revision) {
      try { ({collections: saved} = await json("/items/" + record.id + "/collections")); }
      catch (error) { if (!active.collections || !temporaryDraftError(error)) throw error; }
    }
    if (current !== request || active !== session() || reference()?.id !== record.id) return;
    const changes = pending.filter(entry => entry.item === record.id);
    const memberships = new Set(saved.filter(id => !pendingCollections.has(id) || entries.has(id)));
    for (const change of changes) {
      if (change.error) continue;
      if (change.method === "PUT" && entries.has(change.collection)) memberships.add(change.collection);
      else memberships.delete(change.collection);
    }
    const collections = [...memberships];
    const locked = new Set(changes.map(entry => entry.collection));
    const canWrite = writable(active) && !record.trashed;
    const signature = JSON.stringify([canWrite, collections, [...locked], [...names]]);
    if (signature === membershipSignature) return;
    membershipSignature = signature;
    list.replaceChildren();
    for (const id of collections) {
      const row = document.createElement("li");
      const label = names.get(id) ?? "Collection " + id;
      row.textContent = label;
      if (canWrite) {
        const remove = document.createElement("button");
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", "Remove from " + label);
        remove.disabled = locked.has(id);
        remove.onclick = statusAction("status", () => changeMembership(record, id, "DELETE"));
        row.append(remove);
      }
      list.append(row);
    }
    options(el("membershipTarget"), "Choose a collection", new Set([...collections, ...locked]));
    el("addToCollection").hidden = !canWrite || el("membershipTarget").options.length < 2;
    el("itemCollections").hidden = !collections.length && el("addToCollection").hidden;
  }

  function browseChanges(collection, plain, payload, append) {
    const drafts = pending.filter(entry => entry.item && entry.collection === collection && !entry.error);
    const creating = pendingCollections.get(collection)?.body?.baseRevision === 0;
    if (!payload && (!plain || (!creating && !drafts.length))) return;
    const omitted = new Set(drafts.filter(entry => plain || entry.method === "DELETE").map(entry => entry.item));
    const items = (payload?.items ?? []).filter(item => !omitted.has(item.id));
    if (plain && !append) {
      for (const entry of drafts) {
        if (entry.method === "PUT") items.unshift({id: entry.item, title: entry.title});
      }
    }
    return {...payload, items, localOnly: payload?.localOnly || (!payload && !creating)};
  }

  async function changeMembership(record, id, method) {
    const active = session();
    if (active.collections) {
      const title = pendingReference(record.id)?.title ?? record.data.title;
      const label = (method === "PUT" ? "Add " : "Remove ") + title + (method === "PUT" ? " to " : " from ") + names.get(id);
      await active.collections.stage({collection: id, item: record.id, method, title, label});
      await refreshDrafts(active);
    } else {
      await operation(collectionPath(id, record.id), method);
      await memberships(record);
      await browse();
    }
  }

  function statusAction(id, fn) {
    return async event => {
      event.preventDefault();
      const active = session();
      el(id).textContent = "";
      try { await fn(); }
      catch (error) { if (active === session()) el(id).textContent = error.message; }
    };
  }

  el("manageCollections").onclick = statusAction("collectionStatus", async () => {
    await load();
    updateForm();
    if (!el("collectionDialog").open) el("collectionDialog").showModal();
  });
  el("closeCollections").onclick = () => el("collectionDialog").close();
  el("collectionRecord").onchange = updateForm;
  el("collectionForm").onsubmit = statusAction("collectionStatus", async () => {
    if (writing) return;
    const active = session();
    const previous = formEntry;
    if ((previous?.id ?? "") !== el("collectionRecord").value) throw new Error("Choose the collection to edit again.");
    const body = {baseRevision: previous?.revision ?? 0, name: el("collectionName").value.trim(), parent: el("collectionParent").value || null};
    if (!body.name || /[\p{Cc}]/u.test(body.name)) throw new Error("Expected a collection name");
    const intent = JSON.stringify([previous?.id, body]);
    if (draft?.intent !== intent) draft = {intent, id: previous?.id ?? crypto.randomUUID(), key: crypto.randomUUID()};
    const {id, key} = draft;
    const visited = new Set([id]);
    for (let parent = body.parent; parent; parent = entries.get(parent)?.parent) {
      if (visited.has(parent)) throw new Error("A collection cannot contain itself or an ancestor");
      visited.add(parent);
    }
    writing = true;
    updateAvailability();
    try {
      if (active.collections) {
        const label = previous ? "Edit " + previous.name : "Create " + body.name;
        await active.collections.stage({collection: id, original: previous, method: "PUT", body, label});
        await refreshDrafts(active);
      } else {
        await operation(collectionPath(id), "PUT", body, key);
        await load();
        await memberships(reference());
      }
      if (active !== session()) return;
      el("collectionRecord").value = id;
      updateForm();
      draft = null;
      el("collectionStatus").textContent = active.collections ? "Collection change saved on this device." : "Collection saved.";
    } finally { writing = false; updateAvailability(); }
  });
  el("deleteCollection").onclick = statusAction("collectionStatus", async () => {
    const previous = formEntry;
    if (!previous || previous.id !== el("collectionRecord").value || writing || !confirm("Delete " + previous.name + "?")) return;
    const active = session();
    const body = {baseRevision: previous.revision};
    writing = true;
    updateAvailability();
    try {
      if (active.collections) {
        if ([...entries.values()].some(entry => entry.parent === previous.id)) {
          throw new Error("Move children before deleting this collection.");
        }
        await active.collections.stage({collection: previous.id, original: previous, method: "DELETE", body, label: "Delete " + previous.name});
        await refreshDrafts(active);
        el("collectionStatus").textContent = "Collection deletion saved on this device.";
      } else {
        await operation(collectionPath(previous.id), "DELETE", body);
        await load();
        await memberships(reference());
        await browse();
        el("collectionStatus").textContent = "Collection deleted.";
      }
      updateForm();
    } finally { writing = false; updateAvailability(); }
  });
  el("addToCollection").onsubmit = statusAction("status", async () => {
    const record = reference();
    const id = el("membershipTarget").value;
    if (!record || !id) return;
    await changeMembership(record, id, "PUT");
  });
  el("collectionFilter").onchange = statusAction("status", () => browse());
  function sync(active = session()) {
    if (writable(active)) return active.collections?.replay();
  }
  el("syncCollections").onclick = statusAction("status", () => sync());
  return {load, memberships, reset, prepare, project, sync, browseChanges};
}
