const el = id => document.getElementById(id);
const modeNames = {extract: "Extract text", find: "Find passages", parse: "Extract fields",
  summarise: "Summarise", analyse: "Analyse", discover: "Discover sources"};
const pending = job => job?.state === "queued" || job?.state === "running";
const sourceKey = ({itemId, sha256}) => itemId + "/" + sha256;
const evidenceKey = (findingIndex, evidenceIndex) => findingIndex + "/" + evidenceIndex;
export const researchReconnectMessage = "Waiting for the library to reconnect…";
export const researchJobStatus = job => job.error ?? (job.retryAt ? "Waiting to retry the model…" : job.state);

function pause(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, Math.min(ms, 2_147_483_647));
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", stop, {once: true});
  });
}

export async function requestResearch(run, {signal, waiting}) {
  let backoff = 500;
  for (;;) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(15000);
    try { return await run(AbortSignal.any([signal, timeout])); }
    catch (error) {
      signal.throwIfAborted();
      if (error.details?.retryable === false ||
          (!timeout.aborted && !(error instanceof TypeError) && ![408, 425, 502, 503, 504].includes(error.status))) throw error;
      waiting();
      await pause(Math.max(backoff, (error.retryAfter ?? 0) * 1000) + Math.random() * backoff / 4, signal);
      backoff = Math.min(backoff * 2, 10000);
    }
  }
}

export async function followResearchJob(json, job, {signal, waiting, update, interval = 500}) {
  const path = "/jobs/" + job.id;
  while (pending(job)) {
    signal.throwIfAborted();
    update(job);
    const wait = job.retryAt ? Math.min(5000, Math.max(interval, job.retryAt - Date.now())) : interval;
    await pause(wait, signal);
    job = await requestResearch(signal => json(path, {signal}), {signal, waiting});
  }
  signal.throwIfAborted();
  return job;
}

function button(label, onclick) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.onclick = onclick;
  return element;
}

export function renderResearchResult({job, status, findings, openPage, openDiscovery, openSavedNote, review, reviewMetadata, saveEvidence,
  showSources = false}) {
  findings.replaceChildren();
  const {input, result} = job;
  review.hidden = job.state !== "succeeded" || !reviewMetadata || !result?.metadataProposals?.length;
  review.onclick = review.hidden ? null : () => reviewMetadata(job);
  status.textContent = researchJobStatus(job);
  if (job.state !== "succeeded" || !result) return;
  const titles = new Map(input.sources.map(source => [sourceKey(source), source.title]));
  const notes = new Map(job.savedEvidence?.map(note => [evidenceKey(note.findingIndex, note.evidenceIndex), note]));
  const pageLink = (row, evidence) => {
    const title = titles.get(sourceKey(evidence));
    const label = showSources ? "Read " + (title || "source") + ", page " + evidence.page : "Read PDF page " + evidence.page;
    row.append(button(label, async () => {
      try { await openPage(evidence, title); }
      catch (error) { status.textContent = error.message; }
    }));
  };
  const append = () => findings.appendChild(document.createElement("li"));
  if (input.mode === "extract") {
    const parsed = result.coverage.reduce((sum, source) => sum + source.parsedPages, 0);
    const total = result.coverage.reduce((sum, source) => sum + source.totalPages, 0);
    status.textContent = parsed + " of " + total + " pages with text";
    for (const source of result.sources) {
      for (const page of source.pages.filter(page => page.text)) {
        const heading = document.createElement("strong");
        heading.textContent = (showSources && titles.get(sourceKey(source)) ? titles.get(sourceKey(source)) + " · " : "") +
          "Page " + page.page + (page.method === "ocr" ? " · OCR" : "") + (page.truncated ? " · Partial text" : "");
        const text = document.createElement("p");
        text.textContent = page.text;
        const row = append();
        row.append(heading, text);
        pageLink(row, {...source, page: page.page});
      }
    }
  } else if (input.mode === "discover") {
    status.textContent = result.results.length + " sources found";
    append().append(button("Open discovery results", () => openDiscovery(result)));
  } else {
    status.textContent = result.model + " · " + result.findings.length + " findings";
    for (const [findingIndex, finding] of result.findings.entries()) {
      const row = append();
      row.textContent = finding.field ? finding.field + " · " + finding.claim : finding.claim;
      for (const [evidenceIndex, evidence] of finding.evidence.entries()) {
        const quote = document.createElement("blockquote");
        quote.textContent = "p. " + evidence.page + (evidence.method === "ocr" ? " · OCR" : "") + " · " + evidence.quote;
        row.append(quote);
        pageLink(row, evidence);
        let note = notes.get(evidenceKey(findingIndex, evidenceIndex));
        if (note || saveEvidence) {
          let key;
          const label = () => note?.deleted ? "Page note was deleted" : note ? "Open saved page note" : "Save as page note";
          const control = button(label(), async () => {
            control.disabled = true;
            try {
              if (note) {
                await openSavedNote(note);
                return;
              }
              key ??= crypto.randomUUID();
              note = await saveEvidence(job.id, {findingIndex, evidenceIndex}, key);
              if (!control.isConnected) return;
              control.textContent = label();
              status.textContent = note.deleted ? "Page note was deleted" : "Page note saved";
            } catch (error) {
              if (control.isConnected) status.textContent = error.message;
            } finally { control.disabled = Boolean(note?.deleted); }
          });
          control.disabled = Boolean(note?.deleted);
          row.append(control);
        }
      }
    }
  }
}

export function researchWorkspace({json, openPage, openDiscovery, openSavedNote, reviewMetadata, saveEvidence}) {
  const dialog = el("researchDialog"), form = el("workspaceResearchForm"), mode = el("workspaceResearchMode");
  const status = el("workspaceResearchStatus"), submit = el("startWorkspaceResearch"), history = el("researchHistory");
  const findings = el("workspaceFindings"), detail = el("researchJobDetails");
  const sourceMode = el("workspaceSourceMode"), query = el("workspacePdfQuery"), question = el("workspaceResearchQuestion");
  const nextPage = el("moreResearchJobs");
  const sources = new Map();
  let readable = new Map(), current, selected, next, expanded = false, writable = false;
  let cachedHistory = false, cachedDetail = false;
  let schedule, refreshHistory = false, refreshDetail = false, refreshNotes = false;
  let historyRequest, detailRequest, submission, lastSubmission, lastControl;
  const reconnecting = new Set();
  const connectionStatus = el("workspaceResearchConnection");

  function showConnection() {
    connectionStatus.textContent = reconnecting.size ? researchReconnectMessage : cachedHistory || cachedDetail
      ? "Showing research saved on this device." : "";
    updateSubmit();
  }

  function researchRequest(request, run) {
    return requestResearch(run, {signal: request.signal, waiting() {
      reconnecting.add(request);
      showConnection();
    }}).finally(() => {
      reconnecting.delete(request);
      showConnection();
    });
  }

  async function readSnapshot(request, path) {
    let cached = false;
    const value = await researchRequest(request, signal => json(path, {signal}, () => { cached = true; }));
    return {value, cached};
  }

  const searchSources = () => mode.value === "analyse" && sourceMode.value === "indexed";
  function updateSubmit() {
    const ready = searchSources() ? query.value.trim() && question.value.trim() : sources.size > 0;
    submit.disabled = Boolean(submission) || cachedHistory || cachedDetail || !ready;
  }

  function renderSources() {
    const entries = [...sources].map(([key, source]) => {
      const row = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = source.title + " · " + source.name;
      row.append(name, button("Remove " + source.name, () => {
        sources.delete(key);
        renderSources();
      }));
      return row;
    });
    el("researchSources").replaceChildren(...entries);
    el("researchSourcesEmpty").hidden = entries.length > 0;
    updateSubmit();
  }

  function renderHistory() {
    const focus = document.activeElement?.dataset.job;
    history.replaceChildren();
    for (const job of readable.values()) {
      const row = document.createElement("li");
      const name = job.input.question || modeNames[job.input.mode] + (job.input.sources[0]?.title ? " · " + job.input.sources[0].title : "");
      const control = button(name, () => void select(job.id));
      control.dataset.job = job.id;
      if (selected === job.id) control.setAttribute("aria-current", "true");
      row.append(control, " " + researchJobStatus(job));
      history.append(row);
      if (job.id === focus) control.focus({preventScroll: true});
    }
    el("researchHistoryEmpty").hidden = readable.size > 0;
    nextPage.hidden = !next;
  }

  async function load(append = false) {
    historyRequest?.abort();
    const request = historyRequest = new AbortController();
    const path = "/jobs" + (append && next ? "?after=" + encodeURIComponent(next) : "");
    let snapshot;
    try { snapshot = await readSnapshot(request, path); }
    catch (error) {
      if (dialog.open && !request.signal.aborted) status.textContent = error.message;
      return;
    } finally { if (historyRequest === request) historyRequest = undefined; }
    if (!dialog.open || request.signal.aborted) return;
    const {value: page, cached} = snapshot;
    cachedHistory = cached || (append && cachedHistory);
    if (append) {
      for (const job of page.jobs) readable.set(job.id, job);
      expanded = true;
    } else {
      const jobs = new Map(page.jobs.map(job => [job.id, job]));
      if (expanded) for (const [id, job] of readable) if (!jobs.has(id)) jobs.set(id, job);
      readable = jobs;
    }
    if (append || !expanded) next = page.next;
    renderHistory();
    showConnection();
  }

  function show(job) {
    current = job;
    detail.hidden = false;
    el("researchJobTitle").textContent = modeNames[job.input.mode];
    el("researchJobQuestion").textContent = job.input.question;
    el("researchJobQuestion").hidden = !job.input.question;
    const search = job.input.sourceSearch;
    el("researchJobSearch").textContent = search ? "PDF search terms · " + search.query : "";
    el("researchJobSearch").hidden = !search;
    const names = el("researchJobSources");
    if (search) {
      names.replaceChildren(...job.input.sources.map(source => source.matchedPage ? button(
        (source.title || "PDF") + " · Match on page " + source.matchedPage, async () => {
          try { await openPage({...source, page: source.matchedPage}, source.title); }
          catch (error) { status.textContent = error.message; }
        }) : document.createTextNode(source.title || "PDF")));
    } else names.textContent = job.input.sources.map(source => source.title || "PDF").join(" · ");
    names.hidden = !job.input.sources.length;
    const canWrite = writable && !cachedDetail;
    el("cancelWorkspaceResearch").hidden = !canWrite || !pending(job);
    el("retryWorkspaceResearch").hidden = !canWrite || !["failed", "cancelled"].includes(job.state);
    renderResearchResult({job, status: el("researchJobState"), findings, openPage, openDiscovery, openSavedNote,
      review: el("reviewWorkspaceMetadata"), reviewMetadata: canWrite ? reviewMetadata : null,
      saveEvidence: canWrite ? saveEvidence : null, showSources: true});
  }

  async function select(id, initial, {notesOnly = false} = {}) {
    detailRequest?.abort();
    const request = detailRequest = new AbortController();
    if (selected !== id) {
      selected = id;
      current = null;
      cachedDetail = false;
      detail.hidden = true;
      renderHistory();
      showConnection();
    }
    try {
      const {value: job, cached} = initial ? {value: initial, cached: false} : await readSnapshot(request, "/jobs/" + id);
      if (!dialog.open || request.signal.aborted) return;
      const redraw = !notesOnly || cachedDetail !== cached || JSON.stringify(job.savedEvidence) !== JSON.stringify(current?.savedEvidence);
      cachedDetail = cached;
      if (redraw) show(job);
      showConnection();
    } catch (error) {
      if (dialog.open && !request.signal.aborted) {
        if ([401, 403, 404, 409].includes(error.status)) {
          current = null;
          cachedDetail = false;
          detail.hidden = true;
          findings.replaceChildren();
          showConnection();
        }
        status.textContent = error.message;
      }
    } finally { if (detailRequest === request) detailRequest = undefined; }
  }

  function reload(includeDetail = true) {
    if (!dialog.open) return;
    void load();
    if (includeDetail && selected) void select(selected);
  }

  async function transition(method, suffix, control) {
    if (!current || control.disabled) return;
    const {id, state, attempts} = current;
    const identity = JSON.stringify([id, method, state, attempts]);
    if (lastControl?.identity !== identity) lastControl = {identity, key: crypto.randomUUID()};
    const command = lastControl;
    control.disabled = true;
    try {
      await json("/jobs/" + id + suffix, {method, headers: {"idempotency-key": command.key}});
      if (lastControl === command) lastControl = undefined;
      if (dialog.open) reload(selected === id);
    } catch (error) { status.textContent = error.message; }
    finally { control.disabled = false; }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const specification = searchSources() ? {sourceSearch: {query: query.value.trim()}} :
      {sources: [...sources.values()].map(({itemId, sha256}) => ({itemId, sha256})),
        ...(mode.value !== "parse" && {resolveMovedSources: true})};
    const body = JSON.stringify({mode: mode.value, question: mode.value === "extract" ? undefined : question.value.trim(), ...specification});
    if (lastSubmission?.body !== body) lastSubmission = {body, key: crypto.randomUUID()};
    const request = submission = new AbortController();
    const key = lastSubmission.key;
    updateSubmit();
    status.textContent = "Submitting…";
    try {
      const job = await researchRequest(request, signal => json("/jobs", {method: "POST", body, signal, headers: {"idempotency-key": key}}));
      if (request.signal.aborted) return;
      lastSubmission = null;
      status.textContent = "";
      if (dialog.open) {
        void select(job.id, job);
        // The job can already be complete when the initial response arrives.
        reload();
      }
    } catch (error) { if (!request.signal.aborted) status.textContent = error.message; }
    finally {
      if (submission === request) {
        submission = undefined;
        updateSubmit();
      }
    }
  };

  function updateMode() {
    const search = searchSources();
    el("workspaceSourcePicker").hidden = mode.value !== "analyse";
    el("workspacePinnedPdfs").hidden = search;
    el("workspaceResearchQuestionLabel").hidden = mode.value === "extract";
    el("workspacePdfQueryLabel").hidden = !search;
    query.required = question.required = search;
    updateSubmit();
  }
  mode.onchange = updateMode;
  sourceMode.onchange = updateMode;
  query.oninput = question.oninput = updateSubmit;
  el("openResearchWorkspace").onclick = () => {
    dialog.showModal();
    reload();
  };
  function closeWorkspace(event) {
    event.preventDefault();
    stopRequests();
    dialog.close();
  }
  el("closeResearchWorkspace").onclick = closeWorkspace;
  dialog.addEventListener("cancel", closeWorkspace);
  el("refreshResearchJobs").onclick = () => reload();
  nextPage.onclick = async () => {
    nextPage.disabled = true;
    try { await load(true); }
    finally { nextPage.disabled = false; }
  };
  el("cancelWorkspaceResearch").onclick = event => transition("DELETE", "", event.currentTarget);
  el("retryWorkspaceResearch").onclick = event => transition("POST", "/retry", event.currentTarget);

  function stopRequests() {
    clearTimeout(schedule);
    refreshHistory = refreshDetail = refreshNotes = false;
    historyRequest?.abort();
    detailRequest?.abort();
    submission?.abort();
    historyRequest = detailRequest = submission = undefined;
    reconnecting.clear();
    if (status.textContent === "Submitting…") status.textContent = "";
    showConnection();
  }

  return {
    reset() {
      stopRequests();
      if (dialog.open) dialog.close();
      sources.clear();
      readable.clear();
      current = selected = next = lastSubmission = lastControl = undefined;
      expanded = cachedHistory = cachedDetail = false;
      form.reset();
      detail.hidden = true;
      findings.replaceChildren();
      status.textContent = "";
      renderSources();
      renderHistory();
      showConnection();
    },
    configure(canWrite, modes) {
      writable = canWrite;
      form.hidden = !canWrite || !modes.length;
      for (const option of mode.options) option.disabled = option.hidden = !modes.includes(option.value);
      if (!modes.includes(mode.value)) mode.value = modes.includes("analyse") ? "analyse" : modes[0] ?? "";
      updateMode();
      renderSources();
    },
    pin(source) {
      const key = sourceKey(source);
      if (sources.has(key)) return "This PDF is already in the research workspace.";
      if (sources.size >= 8) return "A research job can use up to eight PDFs.";
      sources.set(key, source);
      renderSources();
      return "PDF added to the research workspace.";
    },
    refresh(changes) {
      if (!dialog.open) return;
      const jobs = (changes ?? []).filter(change => change.kind === "research-job");
      for (const change of jobs) {
        if (readable.has(change.id)) readable.set(change.id, {...readable.get(change.id), state: change.state});
      }
      const hasFindings = current?.result?.findings?.length > 0;
      const notesChanged = hasFindings && changes?.some(change => change.addedAnnotations > 0 ||
        (change.kind === "annotation" && (change.revision === 1 || change.deleted) &&
          current.input.sources.some(source => source.sha256 === change.attachment)));
      refreshHistory ||= !changes || jobs.length > 0;
      refreshDetail ||= !changes || jobs.some(change => change.id === selected);
      refreshNotes ||= notesChanged;
      if (!refreshHistory && !refreshDetail && !refreshNotes) return;
      clearTimeout(schedule);
      schedule = setTimeout(() => {
        if (refreshHistory) void load();
        if (refreshDetail && selected) void select(selected);
        else if (refreshNotes && selected && current?.id === selected) void select(selected, undefined, {notesOnly: true});
        refreshHistory = refreshDetail = refreshNotes = false;
      }, 100);
    }
  };
}
