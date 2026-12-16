import {getDocument, GlobalWorkerOptions, AnnotationMode, TextLayer} from "/pdfjs/pdf.min.mjs";
import {openPdfRanges, pdfRangeSize} from "/pdf-ranges.mjs";

GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
const el = id => document.getElementById(id);

function sortedRect(x1, y1, x2, y2) {
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]
    .map(number => Math.round(number * 1000) / 1000);
}

function clipRect([left, top, right, bottom], viewport) {
  const bounds = [Math.max(left, 0), Math.max(top, 0), Math.min(right, viewport.width), Math.min(bottom, viewport.height)];
  return bounds[2] > bounds[0] && bounds[3] > bounds[1] ? bounds : null;
}

function pageRect(rect, origin, viewport) {
  return clipRect([rect.left - origin.left, rect.top - origin.top, rect.right - origin.left, rect.bottom - origin.top], viewport);
}

function viewportRect([x1, y1, x2, y2], viewport) {
  return sortedRect(...viewport.convertToViewportPoint(x1, y1), ...viewport.convertToViewportPoint(x2, y2));
}

function mark(layer, [left, top, right, bottom], linked = false) {
  const element = document.createElement("span");
  if (linked) element.dataset.linked = "";
  Object.assign(element.style, {left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px"});
  layer.append(element);
}

function citedRects(layer, {quote, start, end}, origin, viewport) {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end !== start + quote.length) return [];
  const {textContentItemsStr: values, textDivs: divs} = layer;
  const spans = [];
  let prefix = "";
  // Match the worker's single-space normalization across PDF text items and within each item.
  for (let index = 0; index < values.length && prefix.length < end; index++) {
    const value = values[index];
    for (const word of value.matchAll(/\S+/gu)) {
      if (prefix) prefix += " ";
      const offset = prefix.length;
      prefix += word[0];
      if (prefix.length > start && offset < end) {
        const node = divs[index]?.firstChild;
        if (node?.nodeType !== Node.TEXT_NODE || node.data !== value) return [];
        const from = word.index + Math.max(0, start - offset);
        const to = word.index + Math.min(end - offset, word[0].length);
        const previous = spans.at(-1);
        if (previous?.node === node) previous.to = to;
        else spans.push({node, from, to});
      }
      if (prefix.length >= end) break;
    }
  }
  if (prefix.slice(start, end) !== quote) return [];
  return spans.flatMap(({node, from, to}) => {
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    return [...range.getClientRects()].map(rect => pageRect(rect, origin, viewport)).filter(Boolean);
  });
}

export async function openReader({record, file, session, json, startPage = 1, readOnly = false, copyPdfLink, offlinePdf, exactPage = false,
  evidence, annotation: linkedId}) {
  const dialog = el("readerDialog");
  if (dialog.open) return;
  const data = await session.cache?.file(file.sha256).then(saved => saved?.arrayBuffer()).catch(() => undefined);
  if (dialog.open || session.notesController.signal.aborted) return;
  const writable = !readOnly && session.actor.role !== "reader" && !record.trashed;
  const outbox = session.annotations;
  const path = "/items/" + record.id + "/annotations";
  const pane = el("readerScroll");
  const sheet = el("readerSheet");
  const text = el("readerText");
  const highlights = el("readerHighlights");
  const evidenceMarks = el("readerEvidenceMarks");
  const evidencePanel = el("readerEvidence");
  const annotationPanel = el("readerAnnotations");
  const list = el("annotationList");
  const status = el("readerStatus");
  const form = el("annotationForm");
  const abort = new AbortController();
  const {signal} = abort;
  let task, ranges, doc, viewport, page = 1, selected, draft, painting = false, writing = false, next;
  let renderTask, textLayer, interval, visible = [], rendered, citation = evidence?.quote ? evidence : null;
  let annotationPage, focusedAnnotation, jumpToAnnotation, focusOnce = Boolean(linkedId);
  const linkedPage = () => linkedId && page === startPage;

  el("readerTitle").textContent = file.name ?? record.data.title;
  el("readerPageTotal").textContent = "";
  el("readerZoom").value = "fit";
  el("readerAnnotationActions").hidden = !writable;
  el("copyPageLink").hidden = !copyPdfLink;
  el("copyPageLink").onclick = copyPdfLink ? () => {
    void copyPdfLink(page, status).catch(error => announce(error.message));
  } : null;
  const pin = el("readerOfflinePdf");
  pin.hidden = true;
  offlinePdf?.(pin, signal, announce);
  el("moreAnnotations").hidden = true;
  el("readerPage").value = 1;
  sheet.hidden = true;
  evidencePanel.hidden = true;
  evidenceMarks.replaceChildren();
  list.replaceChildren();
  closeDraft();
  dialog.showModal();

  function announce(message) {
    if (!signal.aborted) status.textContent = message;
  }

  async function waitForPdf(work) {
    const {signal: pending} = ranges ?? abort;
    const {promise, reject} = Promise.withResolvers();
    const interrupted = () => reject(pending.reason);
    pending.addEventListener("abort", interrupted, {once: true});
    if (pending.aborted) interrupted();
    try { return await Promise.race([work, promise]); }
    finally { pending.removeEventListener("abort", interrupted); }
  }

  function releasePdf() {
    clearInterval(interval);
    renderTask?.cancel();
    textLayer?.cancel();
    void task?.destroy().catch(() => {});
    task = undefined;
  }

  function clearSelection() {
    selected = null;
    el("highlightSelection").disabled = true;
  }

  function revealCitation() {
    evidenceMarks.replaceChildren();
    evidencePanel.hidden = citation?.page !== page;
    if (evidencePanel.hidden) return;
    el("readerEvidenceQuote").textContent = citation.quote;
    const origin = sheet.getBoundingClientRect();
    const ocr = citation.method === "ocr";
    const rects = ocr ? (citation.ocrRects ?? []).flatMap(rect => {
      const clipped = clipRect(viewportRect(rect, viewport), viewport);
      return clipped ? [clipped] : [];
    }) : citedRects(textLayer, citation, origin, viewport);
    for (const rect of rects) mark(evidenceMarks, rect);
    const status = el("readerEvidenceStatus");
    if (ocr) status.textContent = rects.length ? "OCR location. Compare the highlight with the scan."
      : "OCR evidence. Compare the quote with the scan.";
    else status.textContent = rects.length ? "Highlighted on the page." : "The quote could not be located in the PDF text layer.";
    if (rects.length) scrollToRect(rects[0], origin);
  }

  function scrollToRect([left, top, right], origin = sheet.getBoundingClientRect()) {
    const visible = pane.getBoundingClientRect();
    pane.scrollTop += origin.top + top - visible.top - pane.clientHeight / 3;
    if (origin.left + right < visible.left || origin.left + left > visible.right) {
      pane.scrollLeft += origin.left + left - visible.left - pane.clientWidth / 4;
    }
  }

  function selectionChanged() {
    const selection = globalThis.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !viewport) return;
    if (!text.contains(selection.anchorNode) || !text.contains(selection.focusNode)) return;
    const quote = selection.toString().trim();
    if (!quote) return;
    const origin = sheet.getBoundingClientRect();
    const rects = [...selection.getRangeAt(0).getClientRects()].flatMap(rect => {
      const clipped = pageRect(rect, origin, viewport);
      if (!clipped) return [];
      const [left, top, right, bottom] = clipped;
      const result = sortedRect(...viewport.convertToPdfPoint(left, top), ...viewport.convertToPdfPoint(right, bottom));
      return result[0] < result[2] && result[1] < result[3] ? [result] : [];
    });
    selected = rects.length ? {kind: "highlight", quote, rects} : null;
    el("highlightSelection").disabled = !selected || painting;
  }

  function closeDraft() {
    draft = null;
    form.hidden = true;
    form.reset();
    el("annotationQuote").hidden = true;
  }

  function edit(annotation) {
    if (painting || writing || signal.aborted || (draft && !confirm("Discard the current annotation draft?"))) return;
    draft = {...annotation, key: null};
    form.hidden = false;
    const quote = el("annotationQuote");
    quote.hidden = !annotation.quote;
    quote.textContent = annotation.quote ?? "";
    el("annotationComment").value = annotation.comment ?? "";
    el("annotationComment").required = annotation.kind === "page-note";
    el("annotationComment").focus();
  }

  function send(method, id, body, key) {
    return json(path + "/" + id, {method, signal, body: JSON.stringify(body),
      headers: {"idempotency-key": key}});
  }

  function saveMutation(method, id, body, key, original) {
    if (!outbox) return send(method, id, body, key);
    return outbox.stage({id, item: record.id, attachment: file.sha256, page, title: record.data.title,
      file: file.name, created: Date.now(), method, body, key, original});
  }

  function pendingButton(label, operation) {
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = async () => {
      if (writing) return;
      writing = true;
      button.disabled = true;
      try { await operation(); }
      catch (error) { announce(error.message); }
      finally { writing = false; button.disabled = false; }
    };
    return button;
  }

  let displayRequest = 0;
  async function updateList() {
    const request = ++displayRequest;
    const shownPage = page;
    const annotations = focusedAnnotation ? [focusedAnnotation, ...visible.filter(mark => mark.id !== linkedId)] : visible;
    const rows = outbox ? await outbox.page(annotations, record.id, file.sha256, shownPage) : annotations.map(annotation => ({annotation}));
    if (signal.aborted || request !== displayRequest || shownPage !== page || !viewport) return;
    const signature = JSON.stringify(rows);
    if (signature === rendered) return;
    rendered = signature;
    const scrollTop = annotationPanel.scrollTop;
    let jumped = false;
    list.replaceChildren();
    highlights.replaceChildren();
    for (const {annotation, current, draft: pending} of rows) {
      const row = document.createElement("li");
      const linked = linkedPage() && annotation.id === linkedId;
      if (linked) row.setAttribute("aria-current", "true");
      const label = document.createElement("strong");
      const research = annotation.researchEvidence;
      label.textContent = research ? "Research note" : annotation.kind === "highlight" ? "Highlight" : "Page note";
      row.append(label);
      for (const [tag, value] of [["blockquote", annotation.quote], ["p", annotation.comment], ["blockquote", research?.quote]]) {
        if (!value) continue;
        const body = document.createElement(tag);
        body.textContent = value;
        row.append(body);
      }
      if (research?.model || research?.method === "ocr") {
        const source = document.createElement("p");
        source.textContent = [research.model, research.method === "ocr" && "OCR evidence"].filter(Boolean).join(" · ");
        row.append(source);
      }
      if ((research?.method === "pdf-text" || research?.ocrRects?.length) && !(pending?.method === "DELETE" && !pending.conflict)) {
        const locate = document.createElement("button");
        locate.textContent = "Show cited passage";
        locate.onclick = () => { citation = {...research, page: shownPage}; revealCitation(); };
        row.append(locate);
      }
      const rects = pending?.method === "DELETE" && !pending.conflict ? [] : annotation.rects ?? [];
      const projected = rects.map(rect => viewportRect(rect, viewport));
      for (const rect of projected) mark(highlights, rect, linked);
      if (copyPdfLink && !pending) {
        const copy = document.createElement("button");
        copy.textContent = "Copy annotation link";
        copy.onclick = () => { void copyPdfLink(shownPage, status, annotation.id).catch(error => announce(error.message)); };
        row.append(copy);
      }
      if (pending) {
        const state = document.createElement("p");
        const deleted = pending.conflict?.deleted;
        state.textContent = deleted ? "Another editor deleted this annotation."
          : pending.conflict ? "Annotation needs review." : pending.error ? "Annotation sync blocked: " + pending.error
          : pending.method === "DELETE" ? "Deletion pending." : "Annotation pending sync.";
        row.append(state);
        if (deleted) {
          if (writable) row.append(pendingButton("Save as new annotation", () => outbox.saveAsNew(pending)));
        } else if (pending.conflict) {
          const remote = document.createElement("p");
          remote.textContent = "Server comment: " + (current?.comment || "No comment");
          row.append(remote);
          if (writable) row.append(pendingButton(pending.method === "DELETE" ? "Delete updated annotation" : "Apply my comment", () => {
            if (pending.method === "DELETE" && !confirm("Delete the updated annotation?")) return;
            return outbox.resolve(pending);
          }));
        } else if (writable && pending.error) {
          row.append(pendingButton("Retry this annotation", () => outbox.retry(pending)));
        }
        row.append(pendingButton(deleted ? "Keep deletion" : pending.conflict ? "Keep server version" : "Discard annotation draft",
          () => outbox.discard(pending)));
      } else if (writable) {
        const change = document.createElement("button");
        change.textContent = "Edit comment";
        change.onclick = () => edit(annotation);
        const remove = document.createElement("button");
        remove.textContent = "Delete annotation";
        const key = crypto.randomUUID();
        remove.onclick = async () => {
          if (writing || !confirm("Delete this annotation?")) return;
          writing = true;
          remove.disabled = true;
          try {
            await saveMutation("DELETE", annotation.id, {baseRevision: annotation.revision}, key, annotation);
            if (draft?.id === annotation.id) closeDraft();
            if (outbox) await updateList();
            else await refresh();
            announce(outbox ? "Annotation deletion saved on this device." : "Annotation deleted.");
          } catch (error) { announce(error.message); }
          finally { writing = false; remove.disabled = false; }
        };
        row.append(change, remove);
      }
      list.append(row);
      if (linked && jumpToAnnotation) {
        jumpToAnnotation = false;
        jumped = true;
        if (focusOnce) {
          focusOnce = false;
          row.tabIndex = -1;
          row.focus({preventScroll: true});
        }
        annotationPanel.scrollTop = 0;
        if (research && !pending) {
          citation = {...research, page: shownPage, annotation: linkedId};
          revealCitation();
        } else if (projected.length) scrollToRect(projected[0]);
      }
    }
    if (!jumped) annotationPanel.scrollTop = scrollTop;
  }

  function announceMissingAnnotation() {
    if (citation?.annotation === linkedId) { citation = null; revealCitation(); }
    announce("The linked annotation is unavailable on this page.");
  }

  async function loadAnnotations(view, append) {
    // Inserts can shift the batch boundaries, so refresh through the last loaded ID.
    const partial = !append && Boolean(next);
    const through = next ?? visible.at(-1)?.id;
    const annotations = [];
    let after = append ? next : null;
    let batches = 0, focused;
    try {
      do {
        const focus = !append && !batches && linkedPage();
        const response = await json(path + "?" + new URLSearchParams({attachment: file.sha256, page,
          ...(after && {after}), ...(focus && {focus: linkedId})}), {signal});
        if (signal.aborted || view !== annotationPage) return;
        if (after && response.next && response.next <= after) throw new Error("Could not continue loading annotations.");
        annotations.push(...response.annotations);
        if (focus) focused = response.focusedAnnotation;
        after = response.next;
        batches++;
      } while (!append && after && ((!partial && batches < view.batches) || (through && after < through)));
    } catch (error) {
      if (signal.aborted || view !== annotationPage) return;
      if (!append && outbox?.temporary(error)) return updateList();
      throw error;
    }
    const available = annotations.filter(mark => !view.deleted.has(mark.id));
    const hasMore = Boolean(after) || (partial && available.at(-1)?.id > through);
    const current = partial ? available.filter(mark => mark.id <= through) : available;
    visible = append ? visible.concat(current) : current;
    view.batches = append ? view.batches + batches : batches;
    if (!append && linkedPage()) {
      focusedAnnotation = view.deleted.has(linkedId) ? undefined : focused ?? visible.find(mark => mark.id === linkedId);
      if (!focusedAnnotation) announceMissingAnnotation();
    }
    next = hasMore ? (partial ? through : after) : null;
    el("moreAnnotations").hidden = !next;
    await updateList();
  }

  function refresh(append = false, coalesce = false) {
    const view = annotationPage;
    if (coalesce && view.refreshQueued) return view.work;
    if (coalesce) view.refreshQueued = true;
    const work = view.work.then(() => {
      if (coalesce) view.refreshQueued = false;
      if (!signal.aborted && view === annotationPage && (!append || next)) return loadAnnotations(view, append);
    });
    view.work = work.catch(() => {});
    return work;
  }

  function updateControls() {
    el("previousPage").disabled = painting || !doc || page <= 1;
    el("nextPage").disabled = painting || !doc || page >= doc.numPages;
    el("readerPage").disabled = painting || !doc;
    el("readerZoom").disabled = painting || !doc;
    el("copyPageLink").disabled = painting || !viewport;
    el("addPageNote").disabled = painting || !viewport;
    el("highlightSelection").disabled = painting || !selected;
  }

  async function renderPage(number) {
    if (!doc || painting || writing || signal.aborted) return;
    if (draft && !confirm("Discard the current annotation draft?")) {
      el("readerPage").value = page;
      return;
    }
    closeDraft();
    clearSelection();
    painting = true;
    page = Math.max(1, Math.min(number, doc.numPages));
    focusedAnnotation = undefined;
    jumpToAnnotation = linkedPage();
    el("readerPage").value = page;
    updateControls();
    annotationPage = {work: Promise.resolve(), batches: 0, refreshQueued: false, deleted: new Set()};
    ++displayRequest;
    renderTask?.cancel();
    textLayer?.cancel();
    viewport = null;
    next = null;
    visible = [];
    rendered = undefined;
    highlights.replaceChildren();
    evidenceMarks.replaceChildren();
    evidencePanel.hidden = true;
    text.replaceChildren();
    list.replaceChildren();
    el("moreAnnotations").hidden = true;
    announce("Rendering page " + page + "…");
    try {
      const current = await waitForPdf(doc.getPage(page));
      if (signal.aborted) return;
      const initial = current.getViewport({scale: 1});
      const zoom = el("readerZoom").value;
      const width = Math.max(120, pane.clientWidth - 36);
      const scale = zoom === "fit" ? Math.min(2, width / initial.width) : Number(zoom);
      const limit = Math.min(scale, Math.sqrt(16_000_000 / (initial.width * initial.height)));
      viewport = current.getViewport({scale: limit});
      const canvas = el("readerCanvas");
      const pixels = Math.min(2, devicePixelRatio, Math.sqrt(16_000_000 / (viewport.width * viewport.height)));
      sheet.style.width = canvas.style.width = viewport.width + "px";
      sheet.style.height = canvas.style.height = viewport.height + "px";
      sheet.style.setProperty("--total-scale-factor", viewport.scale * viewport.userUnit);
      sheet.style.setProperty("--scale-round-x", "1px");
      sheet.style.setProperty("--scale-round-y", "1px");
      canvas.width = Math.max(1, Math.floor(viewport.width * pixels));
      canvas.height = Math.max(1, Math.floor(viewport.height * pixels));
      renderTask = current.render({canvas, viewport, transform: [pixels, 0, 0, pixels, 0, 0], annotationMode: AnnotationMode.DISABLE});
      textLayer = new TextLayer({textContentSource: current.streamTextContent(), container: text, viewport});
      await waitForPdf(Promise.all([renderTask.promise, textLayer.render()]));
      if (signal.aborted) return;
      sheet.hidden = false;
      pane.scrollTop = 0;
      revealCitation();
      announce("");
      await refresh();
    } catch (error) {
      if (!signal.aborted && ranges?.signal.aborted) {
        sheet.hidden = true;
        viewport = doc = undefined;
        releasePdf();
      }
      announce(error.message);
    }
    finally { painting = false; if (!signal.aborted) updateControls(); }
  }

  function close() {
    abort.abort();
    releasePdf();
    closeDraft();
  }
  const requestClose = () => {
    if (writing || (draft && !confirm("Discard the current annotation draft?"))) return;
    close();
    dialog.close();
  };
  el("closeReader").onclick = requestClose;
  dialog.addEventListener("close", () => {
    // A queued close event can arrive after another PDF opens in this dialog.
    if (!dialog.open) close();
  }, {signal});
  session.notesController.signal.addEventListener("abort", () => { close(); dialog.close(); }, {once: true, signal});
  dialog.addEventListener("cancel", event => { event.preventDefault(); requestClose(); }, {signal});
  document.addEventListener("selectionchange", selectionChanged, {signal});
  window.addEventListener("metis-annotation-changes", event => {
    if (!viewport) return;
    const changes = event.detail.filter(change =>
      (change.addedAnnotations > 0 && change.id === record.id) ||
      (change.item === record.id && change.attachment === file.sha256 && change.page === page));
    const deleted = annotationPage.deleted;
    for (const change of changes) if (change.deleted) deleted.add(change.id);
    if (changes.some(change => change.deleted)) {
      const current = visible.filter(mark => !deleted.has(mark.id));
      const lostFocus = focusedAnnotation && deleted.has(focusedAnnotation.id);
      if (lostFocus) {
        focusedAnnotation = undefined;
        announceMissingAnnotation();
      }
      if (lostFocus || current.length !== visible.length) {
        visible = current;
        void updateList().catch(error => announce(error.message));
      }
    }
    if (changes.some(change => change.deleted || change.addedAnnotations > 0 || !next || change.id <= next ||
      (linkedPage() && change.id === linkedId))) {
      void refresh(false, true).catch(error => announce(error.message));
    }
  }, {signal});
  window.addEventListener("metis-annotation-draft", ({detail: {entry, refresh: reload}}) => {
    if (entry.item !== record.id || entry.attachment !== file.sha256 || entry.page !== page || !viewport) return;
    void (reload && !painting ? refresh(false, true) : updateList()).catch(error => announce(error.message));
  }, {signal});
  text.addEventListener("pointerdown", clearSelection, {signal});
  el("previousPage").onclick = () => renderPage(page - 1);
  el("nextPage").onclick = () => renderPage(page + 1);
  el("readerPageForm").onsubmit = event => { event.preventDefault(); void renderPage(Number(el("readerPage").value) || page); };
  el("readerPage").onchange = () => renderPage(Number(el("readerPage").value) || page);
  el("readerZoom").onchange = () => renderPage(page);
  el("highlightSelection").onclick = () => {
    if (!selected) return;
    if (selected.quote.length > 10000 || selected.rects.length > 64) {
      announce("Select a shorter passage.");
      return;
    }
    edit(selected);
  };
  el("addPageNote").onclick = () => edit({kind: "page-note"});
  el("cancelAnnotation").onclick = () => { if (!writing) closeDraft(); };
  el("moreAnnotations").onclick = () => refresh(true).catch(error => announce(error.message));
  form.onsubmit = async event => {
    event.preventDefault();
    if (!draft || writing || !writable) return;
    writing = true;
    const save = form.querySelector("button");
    save.disabled = true;
    try {
      draft.id ??= crypto.randomUUID();
      const {kind, quote, rects} = draft;
      const body = {kind, attachment: file.sha256, page, baseRevision: draft.revision ?? 0,
        quote, rects, comment: el("annotationComment").value};
      const signature = JSON.stringify(body);
      if (draft.signature !== signature) { draft.signature = signature; draft.key = crypto.randomUUID(); }
      await saveMutation("PUT", draft.id, body, draft.key);
      closeDraft();
      clearSelection();
      if (outbox) await updateList();
      else await refresh();
      announce(outbox ? "Annotation saved on this device." : "Annotation saved.");
    } catch (error) {
      if (error.details?.deleted) {
        announce("Another editor deleted this annotation. Copy your draft before closing.");
        await refresh().catch(() => {});
      } else if (error.details?.current) {
        announce("This annotation changed. Copy your draft before opening the current version.");
        await refresh().catch(() => {});
      } else announce(error.message);
    } finally { writing = false; save.disabled = false; }
  };

  updateControls();
  announce("Opening PDF…");
  try {
    const source = data ? {data: new Uint8Array(data)}
      : await openPdfRanges(session.base + "/blobs/" + encodeURIComponent(file.sha256), {
        headers: session.headers, digest: file.sha256, signal, waiting: () => announce("Waiting for the PDF connection…")
      });
    if (signal.aborted) return;
    ranges = source.range;
    task = getDocument({
      ...source, disableAutoFetch: true, disableStream: true, rangeChunkSize: pdfRangeSize, useWasm: false,
      cMapUrl: "/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "/pdfjs/standard_fonts/"
    });
    doc = await waitForPdf(task.promise);
    if (signal.aborted) return;
    el("readerPage").max = doc.numPages;
    el("readerPageTotal").textContent = "of " + doc.numPages;
    if (exactPage && (!Number.isSafeInteger(startPage) || startPage < 1 || startPage > doc.numPages)) {
      throw new Error("This PDF version has no page " + startPage + ".");
    }
    await renderPage(startPage);
    if (signal.aborted || !doc) return;
    interval = setInterval(() => {
      if (!painting && !writing && !next && !signal.aborted && viewport &&
        (annotationPage.batches <= 1 || !session.changeFeedConnected)) {
        void refresh(false, true).catch(error => { if (error.status === 401 || error.status === 403) announce(error.message); });
      }
    }, 2000);
  } catch (error) {
    doc = undefined;
    releasePdf();
    if (!signal.aborted) updateControls();
    announce(error.message);
  }
}
