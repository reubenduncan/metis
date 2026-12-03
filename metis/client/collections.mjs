const el = id => document.getElementById(id);

export function collectionControls({json, browse, session, reference}) {
  let entries = new Map();
  let names = new Map();
  let request = 0, draft, writing = false, membershipRef, membershipSignature;

  function options(select, placeholder, omitted = new Set()) {
    const previous = select.value;
    select.replaceChildren(new Option(placeholder, ""));
    for (const [id, name] of names) {
      if (!omitted.has(id)) select.add(new Option(name, id));
    }
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  }

  async function load() {
    let all = [], next;
    do {
      const page = await json("/collections" + (next ? "?after=" + encodeURIComponent(next) : ""));
      all = all.concat(page.collections);
      next = page.next;
    } while (next);
    entries = new Map(all.map(entry => [entry.id, entry]));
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
    names = new Map(all.map(entry => [entry.id, path(entry)]).sort((a, b) => a[1].localeCompare(b[1])));
    options(el("collectionFilter"), "All references");
    options(el("collectionRecord"), "New collection");
    el("manageCollections").hidden = session().actor.role === "reader";
  }

  function updateForm() {
    const entry = entries.get(el("collectionRecord").value);
    el("collectionName").value = entry?.name ?? "";
    options(el("collectionParent"), "No parent", new Set([entry?.id]));
    el("collectionParent").value = entry?.parent ?? "";
    el("deleteCollection").hidden = !entry;
  }

  function operation(path, method, data, key = crypto.randomUUID()) {
    return json(path, {method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: {"idempotency-key": key}});
  }

  async function memberships(record) {
    const current = ++request;
    const list = el("collectionMemberships");
    if (membershipRef !== record?.id || !record?.revision || !entries.size) {
      membershipRef = record?.id;
      membershipSignature = undefined;
      list.replaceChildren();
      el("itemCollections").hidden = true;
    }
    if (!record?.revision || !entries.size) return;
    const {collections} = await json("/items/" + record.id + "/collections");
    if (current !== request || reference()?.id !== record.id) return;
    const writable = session().actor.role !== "reader" && !record.trashed;
    const signature = JSON.stringify([writable, collections, [...names]]);
    if (signature === membershipSignature) return;
    membershipSignature = signature;
    list.replaceChildren();
    for (const id of collections) {
      const row = document.createElement("li");
      const label = names.get(id) ?? "Collection " + id;
      row.textContent = label;
      if (writable) {
        const remove = document.createElement("button");
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", "Remove from " + label);
        remove.onclick = statusAction("status", async () => {
          await operation("/collections/" + id + "/items/" + record.id, "DELETE");
          await memberships(record);
          await browse();
        });
        row.append(remove);
      }
      list.append(row);
    }
    options(el("membershipTarget"), "Choose a collection", new Set(collections));
    el("addToCollection").hidden = !writable || el("membershipTarget").options.length < 2;
    el("itemCollections").hidden = !collections.length && el("addToCollection").hidden;
  }

  function statusAction(id, fn) {
    return async event => {
      event.preventDefault();
      el(id).textContent = "";
      try { await fn(); }
      catch (error) { el(id).textContent = error.message; }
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
    const previous = entries.get(el("collectionRecord").value);
    const body = {baseRevision: previous?.revision ?? 0, name: el("collectionName").value, parent: el("collectionParent").value || null};
    const intent = JSON.stringify([previous?.id, body]);
    if (draft?.intent !== intent) draft = {intent, id: previous?.id ?? crypto.randomUUID(), key: crypto.randomUUID()};
    const {id, key} = draft;
    writing = true;
    const submit = el("collectionForm").querySelector("button");
    submit.disabled = true;
    try {
      await operation("/collections/" + id, "PUT", body, key);
      await load();
      el("collectionRecord").value = id;
      updateForm();
      draft = null;
      await memberships(reference());
      el("collectionStatus").textContent = "Collection saved.";
    } finally { writing = false; submit.disabled = false; }
  });
  el("deleteCollection").onclick = statusAction("collectionStatus", async () => {
    const previous = entries.get(el("collectionRecord").value);
    if (!previous || !confirm("Delete " + previous.name + "?")) return;
    await operation("/collections/" + previous.id, "DELETE", {baseRevision: previous.revision});
    await load();
    updateForm();
    await memberships(reference());
    await browse();
    el("collectionStatus").textContent = "Collection deleted.";
  });
  el("addToCollection").onsubmit = statusAction("status", async () => {
    const record = reference();
    const id = el("membershipTarget").value;
    if (!record || !id) return;
    await operation("/collections/" + id + "/items/" + record.id, "PUT");
    await memberships(record);
    await browse();
  });
  el("collectionFilter").onchange = statusAction("status", () => browse());
  return {load, memberships};
}
