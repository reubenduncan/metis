import {bibliographyBatchBytes, bibliographyBatchSize, bibliographyRecord} from "../citations/bibliography.mjs";

const utf8 = new TextEncoder();
const emptyBatchBytes = utf8.encode('{"items":[]}').length;
const maxFileBytes = 64 * 1024 * 1024;

function importBatches(file) {
  if (!Array.isArray(file) || !file.length) throw new Error("Choose a CSL JSON file with an array of references.");
  const batches = [];
  let batch = [], bytes = emptyBatchBytes;
  for (const [index, record] of file.entries()) {
    let item;
    try { item = bibliographyRecord(record); }
    catch (error) { throw new Error("Reference " + (index + 1) + " is invalid. " + error.message); }
    const json = JSON.stringify(item);
    const size = utf8.encode(json).length;
    if (emptyBatchBytes + size > bibliographyBatchBytes) throw new Error("Reference " + (index + 1) + " exceeds the import size limit.");
    if (batch.length === bibliographyBatchSize || bytes + size + Number(batch.length > 0) > bibliographyBatchBytes) {
      batches.push(batch);
      batch = [];
      bytes = emptyBatchBytes;
    }
    bytes += size + Number(batch.length > 0);
    batch.push(json);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function bibliographyDialog({json, download, refresh}) {
  const el = id => document.getElementById(id);
  const dialog = el("bibliographyDialog"), form = el("bibliographyImport");
  const status = el("bibliographyStatus"), field = el("bibliographyFile");
  const importButton = el("importBibliography"), exportButton = el("exportBibliography");
  const summary = counts => "Imported " + counts.imported + " · Already present " + counts.present + " · In Trash " + counts.trashed;

  async function transfer(progress, task) {
    importButton.disabled = exportButton.disabled = field.disabled = true;
    status.textContent = progress;
    try { await task(); }
    catch (error) { status.textContent = error.message; }
    finally { importButton.disabled = exportButton.disabled = field.disabled = false; }
  }

  el("openBibliography").onclick = () => dialog.showModal();
  el("closeBibliography").onclick = () => dialog.close();
  exportButton.onclick = () => transfer("Preparing bibliography…", async () => {
    const parts = ["[\n"];
    let count = 0, after = null;
    do {
      const page = await json("/bibliography" + (after ? "?after=" + encodeURIComponent(after) : ""));
      for (const item of page.items) parts.push((count++ ? ",\n" : "") + JSON.stringify(item));
      after = page.next;
    } while (after);
    parts.push("\n]\n");
    download(new Blob(parts, {type: "application/json"}), "application/json", "metis-bibliography.json");
    status.textContent = count + (count === 1 ? " reference exported." : " references exported.");
  });

  form.onsubmit = event => {
    event.preventDefault();
    const file = field.files[0];
    if (!file) return;
    void transfer("Reading bibliography…", async () => {
      if (file.size > maxFileBytes) throw new Error("Choose a CSL JSON file up to 64 MiB.");
      let records;
      try { records = JSON.parse(await file.text()); }
      catch { throw new Error("The selected file does not contain valid JSON."); }
      const batches = importBatches(records);
      const counts = {imported: 0, present: 0, trashed: 0};
      try {
        for (const [index, batch] of batches.entries()) {
          status.textContent = "Importing batch " + (index + 1) + " of " + batches.length + "…";
          const {items} = await json("/bibliography/import", {method: "POST", headers: {"idempotency-key": crypto.randomUUID()},
            body: '{"items":[' + batch.join(",") + "]}"});
          for (const {status} of items) counts[status]++;
        }
        status.textContent = summary(counts);
        form.reset();
      } catch (error) {
        const completed = Object.values(counts).some(Boolean);
        throw new Error((completed ? summary(counts) + ". " : "") + error.message);
      } finally {
        if (counts.imported) void refresh().catch(() => {});
      }
    });
  };
  return {setWritable(writable) { form.hidden = !writable; }};
}
