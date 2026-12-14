const el = id => document.getElementById(id);
const count = (number, label) => number + " " + label + (number === 1 ? "" : "s");

export function zoteroImportDialog(desktop, refreshLibrary) {
  const template = el("zoteroImportTemplate");
  template.replaceWith(template.content);
  const dialog = el("zoteroImport"), form = el("zoteroImportForm"), controls = el("zoteroImportOptions");
  const status = el("zoteroImportStatus"), issues = el("zoteroImportIssues"), cancel = el("cancelZoteroImport");
  const choose = el("chooseZoteroSource"), close = el("closeZoteroImport"), mappings = el("zoteroMappings");
  let busy = false, importing = false, root;
  function lock(value) {
    busy = controls.disabled = choose.disabled = close.disabled = value;
  }
  desktop.onZoteroMenu(() => { if (!dialog.open) dialog.showModal(); });
  desktop.onZoteroProgress(scanned => {
    if (importing && !cancel.disabled) status.textContent = "Processed " + scanned + " Zotero records…";
  });
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  close.onclick = () => dialog.close();

  async function select(work) {
    if (busy) return;
    lock(true);
    try { await work(); }
    catch (error) { status.textContent = error.message; }
    finally { lock(false); }
  }
  function showRoot(path) {
    root = path;
    el("zoteroLinkedRootPath").textContent = path ?? "";
    el("clearZoteroLinkedRoot").hidden = !path;
  }
  choose.onclick = () => void select(async () => {
    const source = await desktop.selectZoteroSource();
    if (!source) return;
    const libraries = el("zoteroSourceLibrary");
    libraries.replaceChildren(...source.libraries.map(({id, type, name}) => {
      const title = name || (type === "user" ? "Personal library" : type + " library");
      return new Option(title + " (" + id + ")", id);
    }));
    el("zoteroSourcePath").textContent = source.path;
    el("zoteroSourcePath").hidden = form.hidden = false;
    el("zoteroOrigin").value = source.origin;
    status.textContent = "";
    issues.replaceChildren();
    showRoot(undefined);
    mappings.replaceChildren();
  });
  el("chooseZoteroLinkedRoot").onclick = () => void select(async () => {
    const path = await desktop.selectZoteroFolder();
    if (path) showRoot(path);
  });
  el("clearZoteroLinkedRoot").onclick = () => showRoot(undefined);
  el("addZoteroMapping").onclick = () => {
    const row = el("zoteroMappingRow").content.firstElementChild.cloneNode(true);
    row.querySelector("[data-choose]").onclick = () => void select(async () => {
      const path = await desktop.selectZoteroFolder();
      if (path) row.querySelector("[data-folder]").textContent = path;
    });
    row.querySelector("[data-remove]").onclick = () => row.remove();
    mappings.append(row);
    row.querySelector("[data-recorded]").focus();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const dryRun = event.submitter?.id === "previewZoteroImport";
    const options = {dryRun, library: Number(el("zoteroSourceLibrary").value), origin: el("zoteroOrigin").value.trim().toLowerCase(),
      linkedRoot: root, mappings: [...mappings.children].map(row => ({recorded: row.querySelector("[data-recorded]").value,
        folder: row.querySelector("[data-folder]").textContent}))};
    lock(true);
    importing = true;
    cancel.disabled = cancel.hidden = false;
    status.textContent = dryRun ? "Checking Zotero records and files…" : "Importing Zotero records and files…";
    issues.replaceChildren();
    try {
      const result = await desktop.importZotero(options);
      if (!dryRun) void refreshLibrary().catch(() => {});
      status.textContent = result.cancelled ? "Import stopped. You can resume with the same source profile UUID."
        : count(dryRun ? result.ready : result.accepted, "reference") + (dryRun ? " ready" : " processed") + " · " +
          [count(result.collections, "collection"), count(result.notes, "note"), count(result.annotations, "source annotation"),
            ...(result.sharedAnnotations === undefined ? [] : [count(result.sharedAnnotations, "shared PDF annotation")]),
            result.skipped + " skipped", result.failed + " failed"].join(" · ");
      for (const entry of result.issues) {
        const row = document.createElement("li");
        row.textContent = entry.key + " · " + (entry.skipped ?? entry.failed);
        issues.append(row);
      }
      if (result.issuesOmitted) {
        const row = document.createElement("li");
        row.textContent = result.issuesOmitted + " further entries omitted from this list.";
        issues.append(row);
      }
    } catch (error) { status.textContent = error.message; }
    finally {
      importing = false;
      cancel.hidden = true;
      lock(false);
    }
  };
  cancel.onclick = () => {
    cancel.disabled = true;
    status.textContent = "Stopping import…";
    void desktop.cancelZotero().catch(error => { status.textContent = error.message; cancel.disabled = false; });
  };
}
