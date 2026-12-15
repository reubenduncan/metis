import {bibliographyBatchBytes, bibliographyBatchSize, bibliographyRecord, bibliographyTextBytes} from "../citations/bibliography.mjs";
import {temporaryDraftError} from "./draft-replay.mjs";
import {packageDrafts, uploadReferencePackage} from "./package-drafts.mjs";

const utf8 = new TextEncoder();
const emptyBatchBytes = utf8.encode('{"items":[]}').length;
const maxFileBytes = 64 * 1024 * 1024;
const extensions = {json: "json", ris: "ris", bib: "bibtex", bibtex: "bibtex"};
const issueDescriptions = {
  "missing-end-marker": "Recovered a RIS record without an end marker",
  "invalid-reference": "Skipped a record with missing, invalid, or oversized metadata",
  "fields-omitted": "Omitted fields",
  "fields-changed": "Changed fields",
  "citation-key-changed": "Assigned a replacement citation key",
  "unresolved-cross-reference": "Could not resolve a BibTeX cross-reference"
};

async function fileFormat(file) {
  const extension = file.name.toLowerCase().split(".").at(-1);
  if (Object.hasOwn(extensions, extension)) return extensions[extension];
  const sample = await file.slice(0, 8192).text();
  if (/^\s*\[/.test(sample)) return "json";
  if (/^TY[ \t]{1,3}-/m.test(sample)) return "ris";
  if (/^\s*@[a-z]+\s*[{(]/im.test(sample)) return "bibtex";
  throw new Error("Choose a CSL JSON, RIS, or BibTeX bibliography.");
}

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

function describePackageReceipt({status, matchedBy, addedFiles, addedAnnotations, existingAnnotations}) {
  const title = status === "imported" ? "Reference imported" : matchedBy ? "Matched an existing reference" : "Reference already present";
  const results = [title, addedFiles + (addedFiles === 1 ? " file added" : " files added")];
  if (addedAnnotations !== undefined) results.push(addedAnnotations + (addedAnnotations === 1 ? " PDF annotation added" : " PDF annotations added"));
  if (existingAnnotations) results.push(existingAnnotations + (existingAnnotations === 1 ?
    " existing annotation kept" : " existing annotations kept"));
  return results.join(" · ");
}

export function bibliographyDialog({json, download, refresh, session, action}) {
  const el = id => document.getElementById(id);
  const dialog = el("bibliographyDialog"), form = el("bibliographyImport");
  const status = el("bibliographyStatus"), field = el("bibliographyFile");
  const importButton = el("importBibliography"), exportButton = el("exportBibliography");
  const packageForm = el("referencePackageImport"), packageFile = el("referencePackageFile"), packageButton = el("importReferencePackage");
  const formatField = el("bibliographyFormat"), details = el("bibliographyReport");
  const packageAttempts = new WeakMap();
  const summary = counts => "Imported " + counts.imported + " · Already present " + counts.present + " · In Trash " + counts.trashed;
  let working;

  function setBusy(busy) {
    importButton.disabled = exportButton.disabled = field.disabled = formatField.disabled = packageButton.disabled = packageFile.disabled = busy;
  }

  async function transfer(progress, task) {
    const active = session();
    const ticket = working = {};
    delete active.packageFeedback;
    setBusy(true);
    status.textContent = progress;
    details.hidden = true;
    details.open = false;
    try { await task(active); }
    catch (error) { if (session() === active) status.textContent = error.message; }
    finally { if (working === ticket) { working = null; setBusy(false); } }
  }

  function writable(active) {
    return ["owner", "editor"].includes(active.actor?.role) && !active.notesController.signal.aborted;
  }

  async function render(active) {
    if (!active.packages || active !== session()) return;
    const entries = await active.packages.list();
    if (active !== session()) return;
    const canWrite = writable(active) && !active.packageNeedsSignIn;
    el("queuedPackages").hidden = !entries.length;
    el("syncPackages").hidden = !canWrite || entries.every(entry => entry.error);
    el("packageQueue").replaceChildren(...entries.map(entry => {
      const row = document.createElement("li"), label = document.createElement("span");
      const state = entry.error ? "Import blocked: " + entry.error
        : active.packageNeedsSignIn ? "Sign in again to resume" : "Waiting to import";
      label.textContent = `${entry.file.name} · ${state}`;
      row.append(label);
      function button(text, run) {
        const control = document.createElement("button");
        control.textContent = text;
        control.onclick = action(run);
        row.append(control);
      }
      button("Download queued ZIP", () => download(entry.file, "application/zip", entry.file.name));
      if (canWrite && entry.error) button("Retry this package", () => active.packages.retry(entry));
      button("Discard package", () => { if (confirm("Discard this queued reference package?")) return active.packages.discard(entry); });
      return row;
    }));
  }

  async function prepare(active, identity) {
    const signal = active.notesController.signal;
    active.packages = await packageDrafts(active.base, identity, {signal,
      async send(entry) {
        if (active !== session() || !writable(active)) return false;
        try { return await uploadReferencePackage(json, entry, signal, true); }
        catch (error) {
          if (active === session() && dialog.open && active.packageFeedback === entry.id) {
            let message = error.message;
            if (error.status === 401) message = "Sign in again to resume importing this reference package.";
            else if (temporaryDraftError(error)) message = "Reference package saved on this device. Metis will retry automatically. " + error.message;
            status.textContent = message;
          }
          throw error;
        }
      },
      unauthorized() {
        active.packageNeedsSignIn = true;
        void render(active).catch(() => {});
      },
      changed(entry, synced, receipt) {
        if (active !== session()) return;
        void render(active).catch(() => {});
        if (!synced || !receipt) return;
        const message = describePackageReceipt(receipt);
        if (dialog.open && active.packageFeedback === entry.id) status.textContent = message;
        else el("status").textContent = message;
        void refresh().catch(() => {});
      }
    });
  }

  async function replay(active = session()) {
    if (!active?.packages || active !== session()) return;
    await render(active);
    if (active === session() && writable(active)) await active.packages.replay();
  }

  el("syncPackages").onclick = action(() => replay());

  function showReport(report) {
    if (!report?.issueCount) return;
    el("bibliographyReportSummary").textContent = "Conversion issues (" + report.issueCount + ")";
    const issues = report.issues.map(({record, kind, fields}) => {
      const row = document.createElement("li");
      row.textContent = "Reference " + record + " · " + (issueDescriptions[kind] ?? kind) + (fields ? " · " + fields.join(", ") : "");
      return row;
    });
    if (issues.length < report.issueCount) {
      const extra = document.createElement("li");
      extra.textContent = (report.issueCount - issues.length) + " more issues";
      issues.push(extra);
    }
    el("bibliographyIssues").replaceChildren(...issues);
    details.hidden = false;
  }

  el("openBibliography").onclick = () => dialog.showModal();
  el("closeBibliography").onclick = () => dialog.close();
  formatField.onchange = () => { exportButton.textContent = "Export library as " + formatField.selectedOptions[0].textContent; };
  exportButton.onclick = () => transfer("Preparing bibliography…", async () => {
    const format = formatField.value;
    if (format !== "json") {
      const {parts, report} = await json("/bibliography/export/" + format);
      const extension = format === "bibtex" ? "bib" : "ris";
      download(new Blob(parts, {type: "text/plain;charset=utf-8"}), "text/plain;charset=utf-8", "metis-bibliography." + extension);
      showReport(report);
      status.textContent = report.converted + (report.converted === 1 ? " reference exported." : " references exported.");
      return;
    }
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
      const format = await fileFormat(file);
      let records, report;
      if (format === "json") {
        if (file.size > maxFileBytes) throw new Error("Choose a CSL JSON file up to 64 MiB.");
        try { records = JSON.parse(await file.text()); }
        catch { throw new Error("The selected file does not contain valid JSON."); }
      } else {
        if (file.size > bibliographyTextBytes) throw new Error("Choose a RIS or BibTeX file up to 16 MiB.");
        ({items: records, report} = await json("/bibliography/parse/" + format, {method: "POST", body: file,
          headers: {"content-type": "text/plain"}}));
        showReport(report);
      }
      const batches = report && !records.length ? [] : importBatches(records);
      const counts = {imported: 0, present: 0, trashed: 0};
      try {
        for (const [index, batch] of batches.entries()) {
          status.textContent = "Importing batch " + (index + 1) + " of " + batches.length + "…";
          const {items} = await json("/bibliography/import", {method: "POST", headers: {"idempotency-key": crypto.randomUUID()},
            body: '{"items":[' + batch.join(",") + "]}"});
          for (const {status} of items) counts[status]++;
        }
        status.textContent = summary(counts) + (report?.skipped ? " · Skipped " + report.skipped : "");
        form.reset();
      } catch (error) {
        const completed = Object.values(counts).some(Boolean);
        throw new Error((completed ? summary(counts) + ". " : "") + error.message);
      } finally {
        if (counts.imported) void refresh().catch(() => {});
      }
    });
  };
  packageForm.onsubmit = event => {
    event.preventDefault();
    const file = packageFile.files[0];
    if (!file) return;
    void transfer("Verifying and importing the reference package…", async active => {
      if (file.size > 128 * 1024 * 1024) throw new Error("Choose a reference package ZIP up to 128 MiB.");
      const signal = active.notesController.signal;
      let attempt = packageAttempts.get(file);
      if (attempt?.active !== active) {
        const key = crypto.randomUUID();
        attempt = {active, draft: {key, id: key, file, created: Date.now()}, interrupted: false};
        packageAttempts.set(file, attempt);
      }
      if (active.packages && !attempt.interrupted) {
        active.packageFeedback = attempt.draft.id;
        try {
          await active.packages.stage(attempt.draft);
          signal.throwIfAborted();
          status.textContent = "Reference package queued for import.";
          packageAttempts.delete(file);
          packageForm.reset();
          return;
        } catch (error) {
          if (error.name !== "QuotaExceededError") throw error;
        }
      }
      try {
        const receipt = await uploadReferencePackage(json, attempt.draft, signal, attempt.interrupted);
        signal.throwIfAborted();
        status.textContent = describePackageReceipt(receipt);
      } catch (error) {
        attempt.interrupted ||= error.status === 401 || temporaryDraftError(error);
        throw error;
      }
      packageAttempts.delete(file);
      packageForm.reset();
      void refresh().catch(() => {});
    });
  };
  return {prepare, render, replay, reset() {
    working = null;
    setBusy(false);
    if (dialog.open) dialog.close();
    packageForm.reset();
    status.textContent = "";
    details.hidden = true;
    el("queuedPackages").hidden = true;
    el("packageQueue").replaceChildren();
  }, setWritable(writable) { form.hidden = packageForm.hidden = !writable; }};
}
