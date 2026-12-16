import {watchLibrary} from "./events.mjs";
import {collectionControls} from "./collections.mjs";
import {editQueue} from "./edit-queue.mjs";
import {annotationDrafts} from "./annotation-drafts.mjs";
import {pdfUploads} from "./pdf-uploads.mjs";
import {draftNeedsSignIn, draftSignInStatus, temporaryDraftError} from "./draft-replay.mjs";
import {sharedNote} from "./notes.mjs";
import {flushNote, noteOutbox} from "./note-outbox.mjs";
import {referenceEditor} from "./reference-editor.mjs";
import {bibliographyDialog} from "./bibliography.mjs";
import {followResearchJob, renderResearchResult, requestResearch, researchJobStatus, researchReconnectMessage,
  researchWorkspace} from "./research.mjs";
import {metadataReview} from "./metadata-review.mjs";
import {duplicateDialog} from "./duplicates.mjs";
import {readResultPages, resultWindow} from "./results.mjs";
import {cacheableLibraryRead, hostedCache, libraryReadUnavailable} from "./hosted-cache.mjs";
import {desktopResearchControl} from "./desktop-research.mjs";
import {zoteroImportDialog} from "./zotero-import.mjs";
import {desktopReferenceLinkUrl, readDesktopReferenceLink, readReferenceLink, referenceLinkUrl} from "./reference-links.mjs";
import {arxivIdentifier, arxivOrigin, arxivReference} from "../citations/arxiv-identifier.mjs";
import {copyReferenceIdentifiers} from "../citations/reference-identifiers.mjs";
import {readZoteroLink} from "../citations/zotero-links.mjs";
const el = id => document.getElementById(id);
let noteSession, researchJob, researchEnabled = false;
let pmcPdfsEnabled = false, arxivPdfsEnabled = false;
let session, selected, nextPage, pageRequest, displayedQuery, selection = 0, debounce;
let displayedPages = [], displayedDepth = 1;
let openingReference, selectedEdit, edits, saving = false;
let libraryEvents;
let viewingTrash = false;
const trashAttempts = new WeakMap();
const offlinePdfChanges = new EventTarget();
const signInReferenceKey = "metis:reference-before-sign-in";
const pendingDesktopReferenceKey = "metis:pending-desktop-reference";
const pendingDesktopReferenceMessage = "The link will open when the shared library is reachable.";
let pendingDesktopReference, desktopReferenceRetry, linkAttempt = 0;
if (!window.metisDesktop) {
  try {
    const pending = sessionStorage.getItem(signInReferenceKey);
    sessionStorage.removeItem(signInReferenceKey);
    if (!location.hash && pending && readReferenceLink(pending)) history.replaceState(null, "", location.pathname + location.search + pending);
  } catch {}
  const linked = readReferenceLink(location.hash);
  if (linked) el("scope").value = linked.library;
}
const results = resultWindow({viewport: el("itemsViewport"), list: el("items"), measure: el("resultMeasure"),
  activate: entry => action(async () => {
    const record = await openReference(entry.id);
    if (entry.page && record) {
      const file = objectList(record.data.attachments).find(file => file.sha256 === entry.sha256);
      if (file) await readPdf(record, file, entry.page);
    }
  })()});
const organization = collectionControls({json, browse, session: () => session, reference: () => selected,
  pendingReference: id => selectedEdit?.id === id && selectedEdit, download: downloadLocal});
const metadata = referenceEditor(el("edit"), el("creatorRow"));
const bibliography = bibliographyDialog({json, download: downloadLocal, refresh: () => browse(false, true), session: () => session, action});
const duplicates = duplicateDialog({json, openReference: id => action(() => openReference(id))(), refresh: () => browse(false, true)});
const reviewMetadata = metadataReview({json, label: metadata.label, describe: metadata.describe,
  openEvidence: readResearchEvidence, saved: receipt => { void refreshInspectedReference(receipt.id); }});
const research = researchWorkspace({json, openPage: readResearchEvidence, openSavedNote: openResearchNote, reviewMetadata,
  saveEvidence: saveResearchEvidence, openDiscovery(result) {
  el("discoveryDialog").showModal();
  return showDiscovery(() => result);
}});

async function api(path, options = {}) {
  const active = session;
  const response = await fetch(active.base + path, {...options, headers: {
    ...active.headers, "content-type": "application/json", ...options.headers
  }});
  if (active !== session) throw new Error("Library connection changed");
  if (!response.ok) {
    const message = await response.json().catch(() => ({}));
    const id = response.status === 500 ? response.headers.get("x-metis-error-id") : null;
    const description = message.error ?? `Request failed (${response.status})`;
    const error = new Error(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id ?? "")
      ? `${description} (error ID ${id})` : description);
    error.status = response.status;
    error.details = message.details;
    const retryAfter = response.headers.get("retry-after");
    if (/^\d{1,8}$/.test(retryAfter ?? "")) error.retryAfter = Number(retryAfter);
    else if (retryAfter && /[a-z]/i.test(retryAfter)) {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) error.retryAfter = Math.max(0, (date - Date.now()) / 1000);
    }
    throw error;
  }
  return response;
}
async function json(path, options, onCachedRead) {
  const active = session;
  const cache = active.cache;
  const save = cache && cacheableLibraryRead(path, options?.method);
  try {
    const read = async () => {
      if (session !== active) throw new Error("Library connection changed");
      return (await api(path, options)).json();
    };
    return await (save ? cache.readOnline(path, read) : read());
  } catch (error) {
    const timedOut = Boolean(onCachedRead) && options?.signal?.reason?.name === "TimeoutError";
    if (session !== active || !cache || (options?.signal?.aborted && !timedOut)) throw error;
    if (error.status === 401) await cache.invalidate().catch(() => {});
    if (save && [403, 404, 409].includes(error.status)) await cache.forgetRead(path).catch(() => {});
    if (save && (libraryReadUnavailable(error) || timedOut)) {
      const value = await cache.load(path).catch(() => undefined);
      if (value !== undefined && active === session && (!options?.signal?.aborted || timedOut)) {
        el("hostedOffline").hidden = false;
        onCachedRead?.();
        return value;
      }
    }
    throw error;
  }
}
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
async function openReference(id) {
  const ticket = ++selection;
  const active = session;
  const opening = openingReference = {id, revision: 0};
  stopInlineResearch();
  libraryEvents?.focus(null);
  el("inspector").hidden = true;
  noteSession?.abort();
  try {
    const pending = !viewingTrash && await edits.get(id);
    if (ticket !== selection || active !== session) return;
    const record = pending?.original ?? await json("/items/" + id);
    if (ticket !== selection || active !== session) return;
    inspect(record, pending);
    if (opening.revision > record.revision) libraryEvents?.refreshOpenReference();
    return record;
  } finally {
    if (openingReference === opening) openingReference = undefined;
  }
}

async function browse(append = false, quiet = false, changedItems) {
  const active = session;
  while (quiet && pageRequest) {
    await pageRequest.finished;
    if (active !== session) return;
  }
  const mode = el("searchMode").value;
  const pdf = mode === "pdf";
  const params = new URLSearchParams({q: el("search").value,
    collection: el("collectionFilter").value, tag: el("tagFilter").value.trim()});
  if (mode === "metadata") params.set("mode", mode);
  if (viewingTrash) params.set("view", "trash");
  const route = pdf ? "/search?" : "/items?";
  const query = route + params;
  if (append && (!nextPage || displayedQuery !== query || pageRequest)) return;
  const preserve = displayedQuery === query;
  const previous = preserve ? displayedPages : [];
  const depth = (preserve ? displayedDepth : 1) + Number(append);
  pageRequest?.controller.abort();
  const controller = new AbortController();
  const {promise: finished, resolve} = Promise.withResolvers();
  const request = pageRequest = {controller, finished};
  const {signal} = controller;
  const more = el("more");
  more.setAttribute("aria-disabled", "true");
  try {
    const collection = params.get("collection");
    const project = !pdf && !viewingTrash && collection && session.collections;
    const plain = !params.get("q") && !params.get("tag");
    const pages = await readResultPages(async after => {
      const queryParams = new URLSearchParams(params);
      if (after) queryParams.set("after", after);
      try { return await json(route + queryParams, {signal}); }
      catch (error) {
        if (signal.aborted || !project || after || !temporaryDraftError(error)) throw error;
        const pending = organization.browseChanges(collection, plain);
        if (!pending) throw error;
        el("hostedOffline").hidden = false;
        return pending;
      }
    }, previous, {append, depth, pdf, changedItems, signal});
    if (signal.aborted) return;
    const payload = pages.at(-1);
    const visible = append ? [payload] : pages;
    const rows = visible.flatMap((page, index) => {
      if (pdf) return page.hits.map(hit => ({id: hit.itemId, key: [hit.itemId, hit.sha256, hit.page].join("/"),
        page: hit.page, sha256: hit.sha256, title: hit.title + " · page " + hit.page,
        excerpt: (hit.method === "ocr" ? "OCR · " : "") + hit.snippet}));
      const display = project ? organization.browseChanges(collection, plain, page, append || index > 0) : page;
      return display.items.map(item => ({id: item.id, key: item.id, title: item.title + (item.duplicateOf ? " · Duplicate" : "")}));
    });
    const reveal = document.activeElement === more;
    const focusLost = results.set(rows, {append, preserve, pdf, next: Boolean(payload.next), reveal}) === false;
    if (focusLost) el("search").focus();
    if (reveal && !payload.next && document.activeElement === more && !results.restoreFocus()) el("search").focus();
    displayedQuery = query;
    displayedPages = pages;
    displayedDepth = depth;
    nextPage = payload.next;
    more.hidden = !nextPage;
    const status = el("status");
    const partial = "Showing pending changes. Saved results for this collection are unavailable.";
    if (!quiet || payload.localOnly || [partial, "No matching references.", "No matching PDF text."].includes(status.textContent)) {
      status.textContent = payload.localOnly ? partial
        : results.count ? "" : pdf ? "No matching PDF text." : "No matching references.";
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    resolve();
    if (pageRequest === request) {
      pageRequest = null;
      more.removeAttribute("aria-disabled");
    }
  }
}
function objectList(value) {
  return Array.isArray(value) ? value.filter(entry => entry && typeof entry === "object") : [];
}
function appendCatalogueLinks(container, sources, prefix) {
  for (const {provider, url} of objectList(sources)) {
    const base = {Crossref: "https://api.crossref.org/works/", DataCite: "https://api.datacite.org/dois/"}[provider];
    if (typeof base !== "string" || typeof url !== "string" || !url.startsWith(base)) continue;
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = provider;
    container.append(container.childNodes.length ? " · " : prefix, link);
  }
}
function showImportedEvidence(record) {
  const list = el("importedEvidenceList");
  list.replaceChildren();
  function evidence(title, text, remark, open) {
    const entry = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = title;
    entry.append(summary);
    for (const body of [text, remark]) {
      if (!body) continue;
      const paragraph = document.createElement("p");
      paragraph.textContent = body;
      entry.append(paragraph);
    }
    if (open) {
      const show = document.createElement("button");
      show.textContent = "Open annotated page";
      show.onclick = action(open);
      entry.append(show);
    }
    list.append(entry);
  }
  for (const note of objectList(record.data.zotero?.notes)) evidence(note.title || "Zotero note", note.text);
  for (const file of objectList(record.data.attachments)) {
    const name = file.name ?? file.key ?? "Attachment";
    if (file.note) evidence(file.note.title || name, file.note.text);
    for (const annotation of objectList(file.annotations)) {
      let page;
      try {
        const index = JSON.parse(annotation.position).pageIndex;
        if (Number.isSafeInteger(index) && index >= 0) page = index + 1;
      } catch {}
      evidence([name, annotation.pageLabel ? "p. " + annotation.pageLabel : "", annotation.author].filter(Boolean).join(" · "),
        annotation.text, annotation.comment, page && file.sha256 && pdfAttachment(file) ? () => readPdf(record, file, page) : null);
    }
  }
  el("importedEvidence").hidden = !list.childElementCount;
}
function pdfAttachment(file) {
  return (typeof file.contentType === "string" && file.contentType.toLowerCase() === "application/pdf") ||
    [file.name, file.path].some(value => typeof value === "string" && /\.pdf$/i.test(value));
}

function pdfLinkCopier(record, file, attachmentRecord = record) {
  if (pdfAttachment(file)) return (page, status, annotation) =>
    copyReferenceLink(annotation ? record : attachmentRecord, status, file.sha256, page, annotation);
}

function configureOfflinePdf(button, file, active, signal, announce, context) {
  const {cache} = active;
  const {sha256} = file;
  const name = file.name ?? "attachment";
  const current = () => session === active && !signal.aborted;
  let saved;
  button.hidden = true;
  button.disabled = false;

  function label(pinned) {
    if (!current()) return;
    saved = pinned;
    button.textContent = pinned ? "Remove offline copy" : "Keep offline";
    button.setAttribute("aria-label", pinned ? "Remove offline copy of " + name : "Keep " + name + " offline");
    button.hidden = false;
  }

  async function isSaved() {
    const response = await cache.file(sha256);
    void response?.body?.cancel().catch(() => {});
    return Boolean(response);
  }

  offlinePdfChanges.addEventListener(sha256, ({detail}) => {
    if (detail.cache === cache) label(detail.saved);
  }, {signal});
  void isSaved().then(async pinned => {
    if (pinned && current()) await cache.rememberFileRecords(sha256, context.records).catch(() => {});
    if (saved === undefined) label(pinned);
  }).catch(() => {});
  button.addEventListener("click", async () => {
    if (!current() || button.disabled) return;
    button.disabled = true;
    try {
      if (saved) await cache.removeFile(sha256);
      else await cache.saveFile(sha256, await api("/blobs/" + encodeURIComponent(sha256), {signal: active.notesController.signal}), context);
      offlinePdfChanges.dispatchEvent(new CustomEvent(sha256, {detail: {cache, saved: await isSaved()}}));
    } catch (error) {
      if (error.status === 401) await cache.invalidate().catch(() => {});
      if (current()) announce(error.message);
    } finally { if (current()) button.disabled = false; }
  }, {signal});
}

function readerOfflinePdf(file, active, record, attachmentRecord = record, link) {
  if (active.cache && pdfAttachment(file)) {
    const records = attachmentRecord === record ? [record] : [record, attachmentRecord];
    return (button, signal, announce) => configureOfflinePdf(button, file, active, signal, announce, {records, link});
  }
}

async function readPdf(record, file, page = 1, {exactPage = false, annotation, attachmentRecord = record, link,
  current = () => selected === record} = {}) {
  const active = session;
  const {openReader} = await import(new URL("/reader.mjs", location.origin).href);
  if (session === active && current()) await openReader({record, file, session: active, json, startPage: page, exactPage,
    annotation, readOnly: attachmentRecord !== record, copyPdfLink: pdfLinkCopier(record, file, attachmentRecord),
    offlinePdf: readerOfflinePdf(file, active, record, attachmentRecord, link)});
}

async function readResearchEvidence(evidence, title, {keepReference = false} = {}) {
  const active = session;
  const recordPath = "/items/" + encodeURIComponent(evidence.itemId);
  let [record, {openReader}] = await Promise.all([
    json(recordPath).catch(error => {
      if (keepReference || (error.status !== 404 && !(active.cache && libraryReadUnavailable(error)))) throw error;
      return null;
    }), import(new URL("/reader.mjs", location.origin).href)
  ]);
  if (session !== active) return;
  const pinnedPdf = reference => objectList(reference?.data.attachments).find(file => file.sha256 === evidence.sha256);
  let attachment = pinnedPdf(record);
  let offlineLink;
  if (!attachment && !keepReference) {
    const link = {library: active.library, reference: evidence.itemId, attachment: evidence.sha256, page: evidence.page};
    const path = recordPath + "/link?" + new URLSearchParams({attachment: evidence.sha256});
    const resolved = await resolveLinkedTarget(active, link, path)
      .catch(error => {
        if (![404, 409].includes(error.status) && !(active.cache && !error.status)) throw error;
      });
    if (session !== active) return;
    if (resolved?.attachmentAvailable) {
      const holder = await json("/items/" + encodeURIComponent(resolved.id));
      const exact = pinnedPdf(holder);
      if (exact) {
        record = holder;
        attachment = exact;
        offlineLink = {path, data: {resolved}};
      }
    }
  }
  if (!record) throw new Error("The reference for this evidence is unavailable in this library.");
  const file = attachment ?? {sha256: evidence.sha256, name: title ?? record.data.title};
  if (session === active) await openReader({record, file, session: active, json, startPage: evidence.page, readOnly: !attachment,
    exactPage: true, evidence,
    copyPdfLink: attachment && pdfLinkCopier(record, file), offlinePdf: attachment && readerOfflinePdf(file, active, record, undefined, offlineLink)});
}

function showReferenceLink(value = "", message = "") {
  const dialog = el("referenceLinkDialog"), field = el("referenceLinkField");
  field.value = value;
  el("referenceLinkStatus").textContent = message;
  if (!dialog.open) dialog.showModal();
  field.focus();
  if (field.value) field.select();
}

async function copyReferenceLink(record, status, attachment, page, annotation) {
  const active = session;
  const identifiers = annotation ? {annotation} : await copyReferenceIdentifiers(record.data);
  if (active !== session) return;
  const link = {library: active.library, reference: record.id, ...(attachment && {attachment, page}), ...identifiers};
  const url = window.metisDesktop && !active.origin ? desktopReferenceLinkUrl(link) : referenceLinkUrl(active.origin ?? location.origin, link);
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = annotation ? "Annotation link copied." : attachment ? "PDF page link copied." : "Reference link copied.";
  } catch { showReferenceLink(url, "Link selected. Use your device’s copy shortcut."); }
}

function linkCachePath(link, path) {
  return link.annotation ? `/annotation-links/${link.attachment}/${link.annotation}` : path;
}

async function resolveLinkedTarget(active, link, path) {
  const cache = active.cache;
  if (!cache) return json(path);
  const savedPath = linkCachePath(link, path);
  try {
    const result = await cache.readOnline(savedPath, async () => {
      const resolved = await (await api(path)).json();
      active.notesController.signal.throwIfAborted();
      return {resolved};
    });
    if (result.error) throw new Error(result.error);
    return result.resolved;
  } catch (error) {
    if (session !== active) throw error;
    if (error.status === 401) await cache.invalidate().catch(() => {});
    if ([403, 404, 409].includes(error.status)) await cache.save(savedPath, {error: error.message}).catch(() => {});
    if (!libraryReadUnavailable(error)) throw error;

    const saved = await cache.load(savedPath).catch(() => undefined);
    if (saved?.error) throw new Error(saved.error);
    let resolved = saved?.resolved;
    if (!resolved && link.library === active.library) {
      const item = await cache.load("/items/" + link.reference).catch(() => undefined);
      if (item?.id === link.reference && (!link.attachment || objectList(item.data.attachments)
        .some(file => file.sha256 === link.attachment && pdfAttachment(file)))) {
        resolved = {id: item.id, ...(link.annotation && {annotation: {id: link.annotation, page: link.page}})};
      }
    }
    if (!resolved) throw new Error("This link is unavailable offline.", {cause: error});
    if (link.attachment) {
      const offlinePdf = await cache.file(link.attachment).catch(() => undefined);
      if (!offlinePdf) throw new Error("This PDF has no offline copy.", {cause: error});
      await offlinePdf.body?.cancel().catch(() => {});
    }
    if (link.annotation) {
      const params = new URLSearchParams({attachment: link.attachment, page: resolved.annotation?.page, focus: link.annotation});
      const view = await cache.load("/items/" + resolved.id + "/annotations?" + params).catch(() => undefined);
      const mark = view?.focusedAnnotation ?? view?.annotations.find(mark => mark.id === link.annotation);
      if (resolved.annotation?.id !== link.annotation || mark?.id !== link.annotation || mark.item !== resolved.id ||
          mark.attachment !== link.attachment || mark.page !== resolved.annotation.page) {
        throw new Error("The linked annotation is unavailable offline.", {cause: error});
      }
    }
    if (session === active) el("hostedOffline").hidden = false;
    return resolved;
  }
}

async function openLinkedReference(link, {selectReference = true} = {}) {
  const active = session;
  let ticket = selection;
  const attempt = ++linkAttempt;
  const stillOpening = () => session === active && Boolean(active?.actor) && ticket === selection && attempt === linkAttempt;
  const query = new URLSearchParams();
  for (const key of ["attachment", "annotation", "doi", "isbn", "urlDigest", "type"]) if (link[key]) query.set(key, link[key]);
  const path = "/items/" + link.reference + "/link" + (query.size ? "?" + query : "");
  try {
    const resolved = await resolveLinkedTarget(active, link, path);
    if (!stillOpening()) return false;
    if (link.annotation && resolved.annotation?.id !== link.annotation) throw new Error("The linked annotation is unavailable in this library.");
    if (el("readerDialog").open) el("closeReader").click();
    if (el("readerDialog").open) return false;
    const opening = selectReference ? openReference(resolved.id) : json("/items/" + resolved.id);
    ticket = selection;
    const record = await opening;
    if (!record || !stillOpening()) return false;
    if (link.attachment) {
      const attachmentRecord = resolved.attachmentItem ? await json("/items/" + encodeURIComponent(resolved.attachmentItem)) : record;
      const current = () => stillOpening() && (!selectReference || selected === record);
      if (!current()) return false;
      const file = objectList(attachmentRecord.data.attachments).find(candidate => candidate.sha256 === link.attachment && pdfAttachment(candidate));
      if (file) await readPdf(record, file, resolved.annotation?.page ?? link.page,
        {exactPage: true, annotation: resolved.annotation?.id, attachmentRecord, current,
          link: {path: linkCachePath(link, path), data: {resolved}}});
      else if (!selectReference) throw new Error("The linked PDF version is unavailable in this library.");
      else el("status").textContent = "The linked PDF version is unavailable in this library.";
    }
    return true;
  } catch (error) {
    if (stillOpening()) throw error;
    return false;
  }
}

function openResearchNote({id, item, attachment, page}) {
  return openLinkedReference({library: session.library, reference: item, attachment, page, annotation: id}, {selectReference: false});
}

async function openAddressReference(active = session) {
  const link = readReferenceLink(location.hash);
  const desktopLink = !window.metisDesktop && link ? desktopReferenceLinkUrl({...link, origin: location.origin}) : null;
  const launch = el("desktopReferenceLink");
  launch.hidden = !readDesktopReferenceLink(desktopLink);
  if (launch.hidden) launch.removeAttribute("href");
  else launch.href = desktopLink;
  if (!link) return;
  if (!active?.actor) {
    if (!window.metisDesktop) el("scope").value = link.library;
    return;
  }
  if (link.library === active.library) await action(() => openLinkedReference(link))();
  else el("status").textContent = "This link names another library. Use Open reference link to look for it here.";
}

function clearPendingDesktopReference(link) {
  if (pendingDesktopReference !== link) return;
  pendingDesktopReference = null;
  if (desktopReferenceRetry?.link === link) desktopReferenceRetry = undefined;
  if (el("status").textContent === pendingDesktopReferenceMessage) el("status").textContent = "";
  try { sessionStorage.removeItem(pendingDesktopReferenceKey); } catch {}
}

async function openPendingDesktopReference(active = session, backoff = 1000) {
  const link = pendingDesktopReference;
  if (!link || !active?.actor || active.openingDesktopLink === link) return;
  const matchingOrigin = link.origin ? link.origin === (active.origin ?? location.origin) : !active.origin;
  if (!matchingOrigin || link.library !== active.library) {
    el("status").textContent = "Open the linked library from Library connection to view this reference.";
    return;
  }
  active.openingDesktopLink = link;
  try {
    await openLinkedReference(link);
    if (session === active) clearPendingDesktopReference(link);
  } catch (error) {
    if (session !== active || pendingDesktopReference !== link || !active.actor) return;
    const failure = error.cause ?? error;
    if (active.origin && (libraryReadUnavailable(error) || libraryReadUnavailable(failure) ||
        (failure.status && temporaryDraftError(failure)))) {
      const delay = Math.max(backoff, (failure.retryAfter ?? 0) * 1000) + Math.random() * backoff / 4;
      desktopReferenceRetry = {active, link, selection, attempt: linkAttempt, at: Date.now() + delay, backoff: Math.min(backoff * 2, 15_000)};
      el("status").textContent = pendingDesktopReferenceMessage;
    } else {
      clearPendingDesktopReference(link);
      el("status").textContent = error.message;
    }
  } finally {
    if (active.openingDesktopLink === link) active.openingDesktopLink = undefined;
  }
}

function retryPendingDesktopReference() {
  const retry = desktopReferenceRetry;
  if (!retry) return;
  if (session !== retry.active || pendingDesktopReference !== retry.link || !session.actor) {
    desktopReferenceRetry = undefined;
  } else if (selection !== retry.selection || linkAttempt !== retry.attempt) {
    clearPendingDesktopReference(retry.link);
  } else if (Date.now() >= retry.at) {
    desktopReferenceRetry = undefined;
    void openPendingDesktopReference(retry.active, retry.backoff);
  }
}

el("openReferenceLink").onclick = () => {
  const link = readReferenceLink(location.hash);
  showReferenceLink(link ? referenceLinkUrl(location.origin, link) : pendingDesktopReference ? desktopReferenceLinkUrl(pendingDesktopReference) : "");
};
el("closeReferenceLink").onclick = () => el("referenceLinkDialog").close();
el("copyReferenceLink").onclick = action(() => copyReferenceLink(selected, el("status")));
el("referenceLinkForm").onsubmit = async event => {
  event.preventDefault();
  const active = session;
  const value = el("referenceLinkField").value.trim();
  const link = readReferenceLink(value);
  const status = el("referenceLinkStatus"), submit = el("resolveReferenceLink");
  if (!link && !readZoteroLink(value)) { status.textContent = "Enter a Metis or Zotero reference, PDF page, or annotation link."; return; }
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const target = link ?? await json("/zotero-links?" + new URLSearchParams({url: value}), {signal: active.notesController.signal});
    if (session === active && await openLinkedReference(target)) el("referenceLinkDialog").close();
  } catch (error) { if (session === active) status.textContent = error.message; }
  finally { submit.disabled = false; }
};
window.addEventListener("hashchange", () => void openAddressReference());
void openAddressReference();

function saveResearchEvidence(jobId, selection, key) {
  return json("/jobs/" + jobId + "/annotations", {method: "POST", body: JSON.stringify(selection), headers: {"idempotency-key": key}});
}

async function downloadAttachment(file) {
  const response = await session.cache?.file(file.sha256).catch(() => undefined) ?? await api("/blobs/" + encodeURIComponent(file.sha256));
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name ?? "attachment";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

el("exportReferencePackage").onclick = action(async event => {
  const button = event.currentTarget;
  const {id} = selected;
  const includeAnnotations = el("exportPackageAnnotations").checked;
  const includeArchivedPdfs = el("exportPackageArchivedPdfs").checked;
  const query = new URLSearchParams();
  if (includeAnnotations) query.set("annotations", "true");
  if (includeArchivedPdfs) query.set("archivedPdfs", "true");
  button.disabled = true;
  try {
    const response = await api("/items/" + id + "/package" + (query.size ? "?" + query : ""));
    if (includeAnnotations && response.headers.get("x-metis-reference-package-version") !== "2") {
      await response.body?.cancel();
      throw new Error("This gateway needs an update before it can export PDF annotations.");
    }
    if (includeArchivedPdfs && response.headers.get("x-metis-reference-package-archived-pdfs") !== "true") {
      await response.body?.cancel();
      throw new Error("This gateway needs an update before it can export PDFs from archived duplicates.");
    }
    downloadLocal(await response.blob(), "application/zip", "metis-reference-" + id + ".zip");
  } finally { button.disabled = false; }
});

function sendPdf({item, sha256, name, bytes, key, createReference}, signal) {
  const path = createReference ? `/pdf-imports/${item}/${sha256}` : `/items/${item}/pdf/${sha256}`;
  return json(path, {method: "PUT", body: bytes, signal, headers: {
    "content-type": "application/pdf", "idempotency-key": key, "x-metis-filename": encodeURIComponent(name.toWellFormed())
  }});
}

async function preparePdf(file) {
  if (file.size > 64 * 1024 * 1024) throw new Error("PDF uploads support files up to 64 MiB.");
  const bytes = await file.arrayBuffer();
  if (!new TextDecoder().decode(bytes.slice(0, 1024)).includes("%PDF-")) throw new Error("This file does not have a PDF header.");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return {sha256, name: file.name, bytes: new Blob([bytes], {type: "application/pdf"})};
}

function resetPdfImport() {
  el("pdfImportForm").reset();
  el("pdfImportFile").disabled = el("submitPdfImport").disabled = false;
  el("pdfImportStatus").textContent = "";
}

el("openPdfImport").onclick = () => el("pdfImportDialog").showModal();
el("closePdfImport").onclick = () => el("pdfImportDialog").close();
el("pdfImportFile").onchange = () => {
  delete session.pdfImport;
  delete session.pdfImportFeedback;
  el("pdfImportStatus").textContent = "";
};
el("pdfImportForm").onsubmit = async event => {
  event.preventDefault();
  const active = session;
  const input = el("pdfImportFile"), submit = el("submitPdfImport"), status = el("pdfImportStatus");
  const file = input.files[0];
  if (!file || submit.disabled) return;
  input.disabled = submit.disabled = true;
  status.textContent = "Importing PDF…";
  try {
    const upload = active.pdfImport ?? {...await preparePdf(file), createReference: true, item: crypto.randomUUID(),
      key: crypto.randomUUID(), title: file.name.replace(/\.pdf$/i, "").trim() || "Untitled PDF"};
    if (active !== session) return;
    active.pdfImport = upload;
    active.pdfImportFeedback = upload.item;
    if (active.uploads) {
      await active.uploads.stage(upload);
      if (active === session) {
        delete active.pdfImport;
        el("pdfImportForm").reset();
        status.textContent = "PDF saved on this device. Waiting to import.";
      }
      return;
    }
    const receipt = await sendPdf(upload, AbortSignal.any([active.notesController.signal, AbortSignal.timeout(120000)]));
    if (active !== session) return;
    delete active.pdfImport;
    resetPdfImport();
    void browse(false, true).catch(() => {});
    const dialog = el("pdfImportDialog");
    if (dialog.open) {
      dialog.close();
      await openReference(receipt.id);
    }
  } catch (error) {
    if (active === session) status.textContent = error.name === "QuotaExceededError"
      ? "There is not enough device storage to queue this PDF." : error.message;
  } finally {
    if (active === session) input.disabled = submit.disabled = false;
  }
};

function showRepositoryPdfs() {
  const canAttach = session?.actor?.role !== "reader" && selected?.revision && !selected.trashed && !selectedEdit;
  el("pmcPdfs").hidden = !canAttach || !pmcPdfsEnabled || !selected.data.DOI;
  el("arxivPdf").hidden = !canAttach || !arxivPdfsEnabled || !arxivReference(selected.data);
}

function arxivLink({versionedId, license}) {
  const edition = arxivIdentifier(versionedId);
  if (!edition?.version) return null;
  const label = edition.id + "v" + edition.version;
  const link = document.createElement("a");
  link.href = arxivOrigin + "/abs/" + label;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = ["arXiv " + label, license].filter(Boolean).join(" · ");
  return link;
}

el("lookupPmcPdfs").onclick = async () => {
  const active = session;
  const record = selected;
  const signal = noteSession.signal;
  const lookup = el("lookupPmcPdfs"), status = el("pmcPdfStatus"), versions = el("pmcPdfVersions");
  const path = "/items/" + record.id + "/pmc-pdfs";
  const showStatus = message => { status.textContent = message; status.hidden = !message; };
  lookup.disabled = true;
  versions.replaceChildren();
  showStatus("Looking up PDF versions…");
  try {
    const {doi, results} = await json(path, {signal});
    if (signal.aborted) return;
    showStatus(results.length ? "" : "No reusable PDF was found for this DOI.");
    for (const {versionedId, checksum, license, manuscript, retracted} of results) {
      const key = crypto.randomUUID();
      const row = document.createElement("li");
      const add = document.createElement("button");
      const description = document.createElement("span");
      add.textContent = "Attach " + versionedId;
      description.textContent = [license, manuscript && "Author manuscript", retracted && "Retracted"].filter(Boolean).join(" · ");
      row.append(add, description);
      versions.append(row);
      add.onclick = async () => {
        add.disabled = true;
        showStatus("Importing " + versionedId + "…");
        try {
          const receipt = await json(path, {method: "POST", signal, headers: {"idempotency-key": key},
            body: JSON.stringify({doi, versionedId, checksum})});
          if (signal.aborted) return;
          add.textContent = "Attached " + versionedId;
          await refreshInspectedReference(receipt.id);
          if (session === active && selected?.id === record.id) {
            const files = el("researchFile");
            if ([...files.options].some(option => option.value === receipt.sha256)) files.value = receipt.sha256;
            showStatus(receipt.attached ? "PDF attached." : "This PDF is already attached.");
          }
        } catch (error) {
          if (!signal.aborted) { showStatus(error.message); add.disabled = false; }
        }
      };
    }
  } catch (error) {
    if (!signal.aborted) showStatus(error.message);
  } finally { if (!signal.aborted) lookup.disabled = false; }
};

el("arxivLookup").onsubmit = async event => {
  event.preventDefault();
  const active = session;
  const record = selected;
  const signal = noteSession.signal;
  const form = event.currentTarget, lookup = form.querySelector("button");
  const status = el("arxivPdfStatus"), result = el("arxivPdfResult"), version = el("arxivVersion");
  const path = "/items/" + record.id + "/arxiv-pdf";
  const showStatus = message => { status.textContent = message; status.hidden = !message; };
  const wait = seconds => seconds + (seconds === 1 ? " second." : " seconds.");
  lookup.disabled = true;
  result.replaceChildren();
  showStatus("Checking the arXiv version and license…");
  try {
    const source = await json(path + (version.value ? "?version=" + version.valueAsNumber : ""), {signal});
    if (signal.aborted) return;
    const row = document.createElement("li"), link = arxivLink(source);
    if (link) row.append(link);
    result.append(row);
    if (!source.offer) {
      showStatus("This version requires an explicit redistribution license for automatic import.");
      return;
    }
    showStatus("");
    const key = crypto.randomUUID();
    const add = document.createElement("button");
    add.textContent = "Attach " + source.versionedId;
    row.append(add);
    add.onclick = async () => {
      add.disabled = lookup.disabled = true;
      showStatus("Importing " + source.versionedId + "…");
      const options = {method: "POST", signal, headers: {"idempotency-key": key}, body: JSON.stringify({offer: source.offer})};
      try {
        let receipt;
        try { receipt = await json(path, options); }
        catch (error) {
          const seconds = error.details?.retryAfter;
          if (error.status !== 429 || error.details.capacity || !Number.isInteger(seconds) || seconds < 1 || seconds > 15 || signal.aborted) throw error;
          showStatus("arXiv requests are paced. Import resumes in " + wait(seconds));
          await new Promise(resolve => {
            const timer = setTimeout(done, seconds * 1000);
            function done() {
              clearTimeout(timer);
              signal.removeEventListener("abort", done);
              resolve();
            }
            signal.addEventListener("abort", done, {once: true});
          });
          if (signal.aborted) return;
          receipt = await json(path, options);
        }
        if (signal.aborted) return;
        await refreshInspectedReference(receipt.id);
        if (session === active && selected?.id === record.id) {
          const files = el("researchFile");
          if ([...files.options].some(option => option.value === receipt.sha256)) files.value = receipt.sha256;
          showStatus(receipt.attached ? "PDF attached." : "PDF already attached.");
        }
      } catch (error) {
        if (!signal.aborted) {
          const seconds = error.status === 429 && error.details?.retryAfter;
          showStatus(seconds ? "Try the import again in " + wait(seconds) : error.message);
          add.disabled = false;
        }
      } finally { if (!signal.aborted) lookup.disabled = false; }
    };
  } catch (error) {
    if (!signal.aborted) {
      const seconds = error.status === 429 && error.details?.retryAfter;
      showStatus(seconds ? "Try the lookup again in " + wait(seconds) : error.message);
    }
  } finally { if (!signal.aborted) lookup.disabled = false; }
};

el("attachPdf").onsubmit = action(async event => {
  const active = session;
  const record = selected;
  const file = el("pdfFile").files[0];
  const newDraft = record?.revision === 0 && active.uploads && selectedEdit?.method === "PUT";
  if ((!record?.revision && !newDraft) || !file) return;
  const submit = event.currentTarget.querySelector("button");
  submit.disabled = true;
  try {
    const pdf = await preparePdf(file);
    if (selected !== record || session !== active) return;
    if (objectList(record.data.attachments).some(existing => existing.sha256 === pdf.sha256)) {
      el("status").textContent = "This PDF is already attached.";
      return;
    }
    const upload = {item: record.id, ...pdf};
    if (active.uploads) {
      let saved;
      try { saved = await active.uploads.stage({...upload, title: selectedEdit?.title ?? record.data.title}); }
      catch (error) {
        if (error.name === "QuotaExceededError") throw new Error("There is not enough device storage to queue this PDF.");
        throw error;
      }
      if (session === active && selected === record) {
        el("attachPdf").reset();
        el("status").textContent = saved ? "PDF saved on this device. Waiting to upload." : "This PDF is already queued.";
      }
      return;
    }
    await sendPdf({...upload, key: crypto.randomUUID()});
    if (selected === record) {
      const current = await json("/items/" + record.id);
      if (selected === record) inspect(current);
      el("status").textContent = "PDF attached.";
    }
  } finally { submit.disabled = false; }
});
function showReferenceMetadata(record, previous) {
  el("detail").textContent = record.data.title || "New reference";
  const catalogue = el("catalogueEvidence");
  catalogue.replaceChildren();
  appendCatalogueLinks(catalogue, record.data.catalogueEvidence?.sources, "Catalogue records · ");
  catalogue.hidden = !catalogue.childNodes.length;
  metadata.load(record.data, previous);
  el("citation").textContent = "";
  el("portableCitation").hidden = true;
  el("portableCitation").open = false;
  el("citationMarker").value = "";
}

function inspect(record, pending = null, focus = true) {
  noteSession?.abort();
  noteSession = new AbortController();
  const signal = noteSession.signal;
  el("notes").hidden = !record.revision;
  el("note").disabled = true;
  el("note").value = "";
  el("noteStatus").textContent = "";
  delete el("noteStatus").dataset.saving;
  if (record.revision) {
    const active = session;
    if (active.notes) {
      void sharedNote({base: active.base, token: active.token, sessionId: active.sessionId, itemId: record.id, title: record.data.title,
        outbox: active.notes, editable: active.actor.role !== "reader" && !record.trashed, editor: el("note"), status: el("noteStatus"), signal,
        async read(path, signal) {
          const response = await api(path, {signal, redirect: "error"});
          return response.status === 204 ? null : response.json();
        },
        changed: () => { void replayNotes(active).catch(() => {}); }}).catch(() => {
        if (!signal.aborted) el("noteStatus").textContent = "Unable to open the local note.";
      });
    } else el("noteStatus").textContent = "Device note storage is unavailable.";
  }
  selected = record;
  libraryEvents?.focus(record.revision ? record.id : null);
  stopInlineResearch();
  const fileSelect = el("researchFile");
  fileSelect.replaceChildren();
  for (const file of objectList(record.data.attachments)) {
    if (file.sha256 && pdfAttachment(file)) {
      fileSelect.add(new Option(file.name ?? "PDF", file.sha256));
    }
  }
  const readonly = session.actor.role === "reader" || Boolean(record.trashed);
  el("research").hidden = readonly || !researchEnabled || !fileSelect.options.length;
  el("researchState").textContent = "";
  el("researchForm").querySelector("button").disabled = false;
  el("cancelResearch").hidden = true;
  el("reviewInlineMetadata").hidden = true;
  el("findings").replaceChildren();
  selectedEdit = null;
  el("inspector").hidden = false;
  showReferenceMetadata(record);
  el("copyReferenceLink").hidden = !record.revision;
  el("openRetainedReference").hidden = !record.duplicateOf;
  el("files").replaceChildren();
  el("exportPackageArchivedPdfs").checked = false;
  el("exportPackageAnnotations").checked = false;
  el("attachPdf").reset();
  el("pmcPdfVersions").replaceChildren();
  el("pmcPdfStatus").hidden = true;
  el("lookupPmcPdfs").disabled = false;
  el("arxivLookup").reset();
  el("arxivLookup").querySelector("button").disabled = false;
  el("arxivPdfResult").replaceChildren();
  el("arxivPdfStatus").hidden = true;
  for (const file of objectList(record.data.attachments)) {
    if (!file.sha256) {
      if (typeof file.key === "string" && typeof file.status === "string") {
        const row = document.createElement("li");
        row.textContent = (file.name ?? "Zotero attachment " + file.key) + " · " + file.status;
        el("files").append(row);
      }
      continue;
    }
    const name = file.name ?? "attachment";
    const row = button("Download " + name, () => downloadAttachment(file));
    if (/^PMC[1-9]\d{0,11}\.[1-9]\d{0,5}$/.test(file.pmc?.versionedId)) {
      const source = document.createElement("a");
      source.href = "https://pmc.ncbi.nlm.nih.gov/articles/" + file.pmc.versionedId + "/";
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      source.textContent = ["PubMed Central", file.pmc.license].filter(Boolean).join(" · ");
      row.append(source);
    }
    for (const edition of objectList(file.arxivVersions)) {
      const source = arxivLink(edition);
      if (source) row.append(source);
    }
    if (pdfAttachment(file)) {
      const open = document.createElement("button");
      open.textContent = "Read " + name;
      open.onclick = action(() => readPdf(record, file));
      row.prepend(open);
      if (session.cache) {
        const pin = document.createElement("button");
        pin.type = "button";
        configureOfflinePdf(pin, file, session, signal, message => { el("status").textContent = message; }, {records: [record]});
        row.append(pin);
      }
    }
    el("files").append(row);
  }
  results.select(record.id);
  showImportedEvidence(record);
  showEdit(pending);
  void organization.memberships(record).catch(() => {});
  if (focus) el("title").focus();
}

async function refreshInspectedReference(id, {live = false} = {}) {
  if (!live) void browse(false, true).catch(() => {});
  const active = session;
  const record = selected;
  if (record?.id !== id || el("inspector").hidden) return;
  function unchanged() {
    if (session !== active || !active.actor || selected !== record || el("inspector").hidden || selectedEdit || saving || el("setTrash").disabled) return false;
    const {fields, removeFields} = metadata.read(record.data, null);
    return !Object.keys(fields).length && !removeFields.length;
  }
  try {
    if (!live && !unchanged()) return;
    const updated = await json("/items/" + id, {signal: AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)])});
    if (!unchanged()) return;
    if (!live) { inspect(updated, null, false); return; }
    if (updated.revision <= record.revision) return;
    const attachmentsChanged = JSON.stringify(updated.data.attachments) !== JSON.stringify(record.data.attachments);
    const identifiersChanged = updated.data.DOI !== record.data.DOI || updated.data.URL !== record.data.URL;
    if (attachmentsChanged || identifiersChanged || Boolean(updated.trashed) !== Boolean(record.trashed) || updated.duplicateOf !== record.duplicateOf) {
      if (el("readerDialog").open || researchJob || el("noteStatus").dataset.saving || el("pdfFile").files.length ||
          document.activeElement?.closest("#notes, #attachPdf, #research")) {
        el("status").textContent = "Reference updated. Reopen it to see its latest files and details.";
      } else inspect(updated, null, false);
      return;
    }
    const previous = record.data;
    const importedNotesChanged = JSON.stringify(updated.data.zotero?.notes) !== JSON.stringify(previous.zotero?.notes);
    record.data = updated.data;
    record.revision = updated.revision;
    showReferenceMetadata(record, previous);
    showEdit(null);
    if (importedNotesChanged) showImportedEvidence(record);
  } catch {}
}

function trackLibrary(active, after) {
  let refreshCollections = false, refreshAll = false, refreshing = false, refreshFailed = false;
  let refreshTimer, changedItems = new Set();
  let referenceWaiting, readingReference = false;
  function refreshOpenReference() {
    if (!selected?.revision || session !== active || !active.actor || el("inspector").hidden) return;
    referenceWaiting = selected;
    if (readingReference) return;
    readingReference = true;
    void (async () => {
      try {
        while (referenceWaiting && session === active) {
          const record = referenceWaiting;
          referenceWaiting = undefined;
          if (record === selected) await refreshInspectedReference(record.id, {live: true});
        }
      } finally { readingReference = false; }
    })();
  }
  function queueRefresh() {
    if (refreshTimer || refreshing || session !== active) return;
    refreshTimer = setTimeout(async () => {
      refreshTimer = undefined;
      if (session !== active) return;
      refreshing = true;
      const reloadCollections = refreshCollections;
      const ids = refreshFailed || refreshAll ? undefined : [...changedItems];
      refreshCollections = refreshAll = false;
      changedItems.clear();
      try {
        if (reloadCollections) {
          await organization.load();
          if (session !== active) return;
          await organization.memberships(selected);
        }
        if (session === active) {
          await browse(false, true, ids);
          refreshFailed = false;
        }
      } catch { refreshFailed = true; }
      finally {
        refreshing = false;
        if (refreshCollections || refreshAll || changedItems.size) queueRefresh();
      }
    }, 100);
  }
  function schedule(collections, ids) {
    refreshCollections ||= collections;
    refreshAll ||= !ids || refreshFailed;
    if (!refreshAll) {
      for (const id of ids) changedItems.add(id);
    }
    queueRefresh();
  }
  const stream = watchLibrary({...active, after, read: (path, signal) => json(path, {signal, redirect: "error"}),
    ready: () => schedule(true), disconnected() {
    active.changeFeedConnected = false;
  }, restartReplay(cursor) {
    void active.cache?.restartReplay(cursor).catch(() => {});
    schedule(true);
  }, denied() {
    active.changeFeedConnected = false;
    if (session !== active || !active.cache) return;
    void active.cache.invalidate().catch(() => {});
    active.actor = null;
    active.notesController.abort();
    noteSession?.abort();
    el("workspace").hidden = true;
    el("hostedOffline").hidden = true;
    el("status").textContent = active.institutional ? "Your institutional session ended. Sign in again from Library connection."
      : "This shared library credential no longer has access.";
    void renderQueue("You can download the drafts saved on this device.").catch(() => {});
    if (active.notes) void renderNotes(active, "You can download the notes saved on this device.").catch(() => {});
    if (active.annotations) void renderAnnotationDrafts(active).catch(() => {});
    if (active.uploads) void renderPdfUploads(active).catch(() => {});
    void bibliography.render(active).catch(() => {});
    if (active.collections) void organization.project(active).catch(() => {});
  }, presence(frame) {
    if (session !== active) return;
    const status = el("referencePresence");
    const names = frame?.viewers.slice(0, 3).map(viewer => viewer.name) ?? [];
    status.hidden = !names.length;
    status.textContent = names.length ? "Viewing with " + names.join(", ") + (frame.more || frame.viewers.length > 3 ? " and others" : "") : "";
  }, connected: () => {
    active.changeFeedConnected = true;
    if (refreshFailed) schedule(true);
    if (active.origin && !el("hostedOffline").hidden) {
      el("hostedOffline").hidden = true;
      schedule(true);
      void refreshResearchCapabilities(active).catch(() => {});
    }
    research.refresh();
    duplicates.refresh();
    refreshOpenReference();
    void replayEdits().catch(() => {});
    void replayNotes(active).catch(() => {});
    void replayAnnotationDrafts(active).catch(() => {});
    void replayPdfUploads(active).catch(() => {});
    void bibliography.replay(active).catch(() => {});
    void organization.sync(active)?.catch(() => {});
    retryPendingDesktopReference();
  }, receive(changes, after, cursor) {
    if (session !== active) return;
    void active.cache?.applyChanges(changes, after, cursor).catch(() => {});
    const collectionChanged = changes.some(change => change.kind === "collection" || change.kind === "collection-membership");
    const annotations = changes.filter(change => change.kind === "annotation" || change.addedAnnotations > 0);
    if (annotations.length) window.dispatchEvent(new CustomEvent("metis-annotation-changes", {detail: annotations}));
    const indexChanged = el("searchMode").value === "pdf" && changes.some(change => change.kind === "pdf-index");
    if (annotations.length || changes.some(change => change.kind === "research-job")) research.refresh(changes);
    if (changes.some(change => change.kind === "research-policy")) void refreshResearchCapabilities(active).catch(() => {});
    const imported = changes.flatMap(change => change.kind === "bibliography-import"
      ? change.items.filter(item => item.status === "imported").map(item => item.id) : []);
    const references = changes.filter(change => !change.kind);
    if (imported.length || references.length) duplicates.refresh();
    if (collectionChanged || indexChanged || imported.length || references.length) {
      const collection = el("collectionFilter").value;
      const memberships = changes.filter(change => change.kind === "collection-membership" && change.id === collection);
      // Indexed text is shared by all references linking the same PDF digest.
      schedule(collectionChanged, indexChanged ? undefined : [...references.map(change => change.id), ...imported,
        ...memberships.map(change => change.item)]);
    }
    if (openingReference) {
      for (const change of references) {
        if (change.id === openingReference.id && change.revision > openingReference.revision) openingReference.revision = change.revision;
      }
    }
    const record = selected;
    if (record?.revision && references.some(change => change.id === record.id && change.revision > record.revision)) {
      refreshOpenReference();
    }
    if (changes.some(change => change.id === selected?.id && typeof change.trashed === "boolean" &&
      change.trashed !== Boolean(selected?.trashed))) {
      el("status").textContent = "The reference changed Trash state. Reopen it to see the current state.";
    }
  }});
  return {...stream, refreshOpenReference, close() { clearTimeout(refreshTimer); stream.close(); }};
}

function applyResearchCapabilities(caps, role) {
  const canWrite = role === "owner" || role === "editor";
  el("discover").hidden = !caps.externalDiscovery;
  el("findSources").hidden = !caps.externalDiscovery;
  el("askSources").hidden = !canWrite || !caps.modes.includes("discover");
  pmcPdfsEnabled = Boolean(caps.pmcPdfs);
  arxivPdfsEnabled = Boolean(caps.arxivPdfs);
  showRepositoryPdfs();
  const allowed = caps.modes.filter(mode => mode !== "discover");
  research.configure(canWrite, allowed);
  researchEnabled = allowed.length > 0;
  const mode = el("researchMode");
  for (const option of mode.options) option.disabled = option.hidden = !allowed.includes(option.value);
  if (!allowed.includes(mode.value)) mode.value = allowed[0] ?? "";
  researchModeChanged();
}

async function refreshResearchCapabilities(active) {
  const capabilities = await json("/research/capabilities");
  if (session === active) applyResearchCapabilities(capabilities, active.actor.role);
  return capabilities;
}

async function showOpenLibraryError(active, error, retrying = false) {
  if (session !== active) return;
  el("status").textContent = retrying ? "The shared library is unavailable. Reconnecting automatically."
    : active.institutional && error.status === 401 ? "Your institutional session ended. Sign in again from Library connection." : error.message;
  if (edits) await renderQueue("Drafts saved with this credential can be downloaded.").catch(() => {});
  if (active.notes) await renderNotes(active, "Drafts saved with this credential can be downloaded.").catch(() => {});
  if (active.annotations) await renderAnnotationDrafts(active).catch(() => {});
  if (active.uploads) await renderPdfUploads(active).catch(() => {});
  await bibliography.render(active).catch(() => {});
  if (active.collections) await organization.project(active).catch(() => {});
}

async function connectLibrary(library, {token, sessionId, member, base = "/v1/libraries/" + encodeURIComponent(library), origin, draftKey, institutional}) {
  const active = {library, base, token, sessionId, origin, institutional, notesController: new AbortController(),
    sourceSaves: new Map(), resumeDraftsAfterSignIn: Boolean(institutional || sessionId),
    headers: sessionId ? {"x-metis-session": sessionId} : {authorization: "Bearer " + token}};
  const signal = active.notesController.signal;
  let retryTimer, backoff = 1000;
  signal.addEventListener("abort", () => clearTimeout(retryTimer), {once: true});
  if (origin && draftKey) active.cache = hostedCache(draftKey);
  const draftIdentity = draftKey ?? (sessionId ? "institution:" + member : token);
  libraryEvents?.close();
  libraryEvents = null;
  stopInlineResearch();
  resetDiscovery();
  research.reset();
  el("referencePresence").hidden = true;
  noteSession?.abort();
  session?.notesController?.abort();
  pageRequest?.controller.abort();
  displayedQuery = nextPage = null;
  displayedPages = [];
  displayedDepth = 1;
  el("hostedOffline").hidden = true;
  results.set([]);
  session = active;
  el("disconnect").hidden = !active.sessionId;
  edits = null;
  el("queuedEdits").hidden = true;
  el("queuedNotes").hidden = true;
  el("queuedAnnotations").hidden = true;
  el("queuedUploads").hidden = true;
  if (el("pdfImportDialog").open) el("pdfImportDialog").close();
  resetPdfImport();
  organization.reset();
  bibliography.reset();

  function canRetryOpen(error) {
    return error instanceof TypeError || error.name === "TimeoutError" || (error.status && temporaryDraftError(error));
  }

  async function openWorkspace() {
    let caps, actor;
    try {
      const responses = await Promise.allSettled([json("/session"), json("/research/capabilities"), browse()]);
      if (signal.aborted) return;
      const failures = responses.filter(response => response.status === "rejected").map(response => response.reason);
      if (failures.length) {
        const denied = failures.find(error => !canRetryOpen(error));
        throw denied ?? failures.reduce((longest, error) => (error.retryAfter ?? 0) > (longest.retryAfter ?? 0) ? error : longest);
      }
      actor = responses[0].value;
      caps = responses[1].value;
      active.actor = actor;
      await organization.load();
    } catch (error) {
      if (signal.aborted) return;
      active.actor = null;
      if (!origin || !canRetryOpen(error)) throw error;
      await showOpenLibraryError(active, error, true);
      if (signal.aborted) return;
      const wait = Math.max((error.retryAfter ?? 0) * 1000, backoff + Math.random() * backoff / 4);
      backoff = Math.min(backoff * 2, 15_000);
      retryTimer = setTimeout(() => { void openWorkspace().catch(error => showOpenLibraryError(active, error)); },
        Math.min(wait, 2_147_483_647));
      return;
    }
    const after = await active.cache?.resumeCursor(async () => {
      const {cursor} = await json("/changes/head", {signal: AbortSignal.any([signal, AbortSignal.timeout(2500)])});
      return cursor;
    }).catch(() => "0");
    if (signal.aborted) return;
    el("new").hidden = actor.role === "reader";
    el("openPdfImport").hidden = !["owner", "editor"].includes(actor.role);
    bibliography.setWritable(["owner", "editor"].includes(actor.role));
    duplicates.setWritable(["owner", "editor"].includes(actor.role));
    el("team").hidden = actor.role !== "owner";
    applyResearchCapabilities(caps, actor.role);
    el("token").value = "";
    el("connection").hidden = true;
    el("workspace").hidden = false;
    el("disconnect").hidden = Boolean(window.metisDesktop);
    el("search").focus();
    libraryEvents = trackLibrary(active, after);
    void replayNotes(active).catch(() => {});
    void replayAnnotationDrafts(active).catch(() => {});
    void replayPdfUploads(active).catch(() => {});
    void bibliography.replay(active).catch(() => {});
    void organization.sync(active)?.catch(() => {});
    await replayEdits();
    if (session === active) {
      await openAddressReference(active);
      await openPendingDesktopReference(active);
    }
  }

  try {
    const onRemoteEdit = notice => { void refreshRemoteEdit(active, notice).catch(() => {}); };
    const [queue, sourceEdits, notes, annotations] = await Promise.all([
      editQueue(active.base, draftIdentity, {signal, onRemoteChange: onRemoteEdit}),
      // An older open tab can still sync its reference drafts during a rolling upgrade.
      editQueue(active.base + "/discovery-drafts", draftIdentity, {signal, onRemoteChange: onRemoteEdit}),
      noteOutbox(active.base, draftIdentity).catch(() => null),
      origin && annotationDrafts(active.base, draftIdentity, {signal: active.notesController.signal,
        resumeAfterSignIn: active.resumeDraftsAfterSignIn,
        send: entry => {
          active.notesController.signal.throwIfAborted();
          return json("/items/" + entry.item + "/annotations/" + entry.id, {method: entry.method, body: JSON.stringify(entry.body),
            headers: {"idempotency-key": entry.key}, signal: AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)])});
        },
        changed: (entry, refresh) => {
          if (active !== session) return;
          window.dispatchEvent(new CustomEvent("metis-annotation-draft", {detail: {entry, refresh}}));
          void renderAnnotationDrafts(active).catch(() => {});
        }
      }).catch(() => null),
      bibliography.prepare(active, draftIdentity).catch(() => {})
    ]);
    if (session !== active) return;
    edits = queue;
    active.sourceEdits = sourceEdits;
    active.notes = notes;
    notes?.watchStorage(({persisted, state}) => {
      if (persisted && active.actor) void replayNotes(active).catch(() => {});
      else if (persisted || state === "failed") void renderNotes(active).catch(() => {});
    }, signal);
    active.annotations = annotations;
    if (origin) await organization.prepare(active, draftIdentity, queue);
    if (origin) active.uploads = await pdfUploads(active.base, draftIdentity, {signal: active.notesController.signal,
      resumeAfterSignIn: active.resumeDraftsAfterSignIn,
      async send(entry) {
        if ((await queue.get(entry.item))?.method === "PUT") return false;
        active.notesController.signal.throwIfAborted();
        return sendPdf(entry, AbortSignal.any([active.notesController.signal, AbortSignal.timeout(120000)]));
      },
      changed(entry, uploaded) {
        if (active !== session) return;
        void renderPdfUploads(active).catch(() => {});
        if (uploaded) {
          if (entry.createReference && active.pdfImportFeedback === entry.item && el("pdfImportDialog").open) {
            el("pdfImportStatus").textContent = "PDF imported.";
          }
          if (selected?.id === entry.item) el("status").textContent = "PDF attached.";
          void refreshInspectedReference(entry.item).catch(() => {});
        }
      }
    }).catch(() => null);
    if (session !== active) return;
    await openWorkspace();
  } catch (error) {
    await showOpenLibraryError(active, error);
  }
}
el("connect").onsubmit = event => {
  event.preventDefault();
  return connectLibrary(el("scope").value.trim().toLowerCase(), {token: el("token").value});
};
el("disconnect").onclick = action(async () => {
  if (session?.sessionId) {
    const response = await fetch("/auth/sign-out", {method: "POST", headers: session.headers});
    if (!response.ok) throw new Error("Unable to sign out of the institutional session.");
  }
  location.reload();
});
el("institutionSignIn").onclick = action(async () => {
  if (!el("scope").reportValidity()) return;
  const control = el("institutionSignIn");
  control.disabled = true;
  try {
    const response = await fetch("/auth/start", {method: "POST", headers: {"content-type": "application/json"},
      body: JSON.stringify({library: el("scope").value.trim().toLowerCase()})});
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    try {
      if (readReferenceLink(location.hash)) sessionStorage.setItem(signInReferenceKey, location.hash);
    } catch {}
    location.assign(payload.location);
  } finally { control.disabled = false; }
});
el("search").oninput = el("tagFilter").oninput = () => {
  pageRequest?.controller.abort();
  clearTimeout(debounce);
  debounce = setTimeout(action(() => browse()), 100);
};
el("searchMode").onchange = action(async () => {
  clearTimeout(debounce);
  nextPage = null;
  el("more").hidden = true;
  const mode = el("searchMode").value;
  const pdf = mode === "pdf";
  el("searchLabel").textContent = {pdf: "Search PDF text", metadata: "Search reference details", titles: "Search titles"}[mode];
  el("search").maxLength = pdf ? 300 : 500;
  await browse();
});
el("more").onclick = action(() => browse(true));
el("backToResults").onclick = () => { if (!results.restoreFocus()) el("search").focus(); };
el("openRetainedReference").onclick = action(() => openReference(selected.duplicateOf));
function closeInspector() {
  ++selection;
  openingReference = undefined;
  stopInlineResearch();
  noteSession?.abort();
  selected = null;
  results.select(null);
  libraryEvents?.focus(null);
  selectedEdit = null;
  el("inspector").hidden = true;
}
el("trashView").onclick = action(async () => {
  viewingTrash = !viewingTrash;
  closeInspector();
  clearTimeout(debounce);
  el("trashView").setAttribute("aria-pressed", String(viewingTrash));
  el("workspaceHeading").textContent = viewingTrash ? "Trash" : "Library";
  el("new").hidden = viewingTrash || session.actor.role === "reader";
  el("openPdfImport").hidden = viewingTrash || !["owner", "editor"].includes(session.actor.role);
  const modes = el("searchMode");
  modes.querySelector('option[value="pdf"]').disabled = viewingTrash;
  if (viewingTrash && modes.value === "pdf") {
    modes.value = "titles";
    await modes.onchange();
  } else {
    await browse();
  }
});
el("setTrash").onclick = action(async () => {
  const record = selected;
  if (!record?.revision || selectedEdit) return;
  if (!record.trashed) {
    const edits = metadata.read(record.data, null);
    if (Object.keys(edits.fields).length || edits.removeFields.length) throw new Error("Save your edits before moving this reference to Trash.");
  }
  const button = el("setTrash");
  if (button.disabled) return;
  const key = trashAttempts.get(record) ?? crypto.randomUUID();
  trashAttempts.set(record, key);
  button.disabled = true;
  try {
    await json("/items/" + record.id + "/trash", {
      method: "PUT", headers: {"idempotency-key": key},
      body: JSON.stringify({baseRevision: record.revision, trashed: !record.trashed})
    });
    if (selected === record) closeInspector();
    await browse();
    el("status").textContent = record.trashed ? "Reference restored." : "Reference moved to Trash.";
  } finally {
    button.disabled = false;
  }
});
el("new").onclick = () => {
  ++selection;
  inspect({id: crypto.randomUUID(), revision: 0, data: {title: "", type: "article-journal"}});
};
function showEdit(entry) {
  selectedEdit = entry;
  const conflict = entry?.conflict;
  const readonly = session.actor.role === "reader" || Boolean(selected?.trashed);
  const canAttach = !readonly && (selected?.revision || (session.uploads && entry?.method === "PUT"));
  el("source").hidden = !selected?.revision && !canAttach;
  el("attachPdf").hidden = !canAttach;
  el("referencePackageControls").hidden = !selected?.revision || Boolean(selected.trashed) || Boolean(entry);
  showRepositoryPdfs();
  el("cite").hidden = !selected?.revision;
  const body = entry ? JSON.parse(entry.body) : {};
  const values = body.fields ?? body.data ?? {};
  const removed = body.removeFields ?? [];
  const staged = new Set([...Object.keys(values), ...removed]);
  metadata.apply(values, removed);
  if (entry) metadata.reveal(staged);
  metadata.editable(readonly || (entry && !conflict) ? new Set() : conflict ? staged : null);
  el("setTrash").hidden = session.actor.role === "reader" || !selected?.revision || Boolean(entry);
  el("setTrash").textContent = selected?.trashed ? "Restore reference" : "Move to Trash";
  el("saveReference").disabled = readonly || Boolean(entry) || saving;
  el("editStatus").hidden = !entry;
  el("editStatus").textContent = entry?.error ?? (entry ? "Saved on this device. Waiting to sync." : "");
  el("editConflict").hidden = !conflict;
  const list = el("conflictFields");
  list.replaceChildren();
  for (const {field, proposed, remote, remove} of conflict?.fields ?? []) {
    const row = document.createElement("li");
    row.textContent = metadata.label(field) + " · Current: " + metadata.describe(field, remote)
      + " · Yours: " + (remove ? "Remove field" : metadata.describe(field, proposed));
    list.append(row);
  }
}

function downloadLocal(contents, type, name) {
  const url = URL.createObjectURL(new Blob([contents], {type}));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function downloadEdit(entry) {
  if (entry.kind === "discovery") {
    downloadLocal(JSON.stringify({idempotencyKey: entry.key, request: JSON.parse(entry.body)}, null, 2),
      "application/json", "metis-source-" + entry.key + ".json");
    return;
  }
  const data = {reference: entry.id, ...JSON.parse(entry.body)};
  downloadLocal(JSON.stringify(data, null, 2), "application/json", "metis-edit-" + entry.id + ".json");
}

async function renderAnnotationDrafts(active) {
  const entries = await active.annotations.list();
  if (session !== active) return;
  const permitted = active.actor && active.actor.role !== "reader";
  const needsSignIn = active.annotations.needsSignIn();
  el("queuedAnnotations").hidden = !entries.length;
  el("syncAnnotations").hidden = !permitted || needsSignIn || active.notesController.signal.aborted;
  el("annotationQueue").replaceChildren(...entries.map(entry => {
    const row = document.createElement("li");
    const title = document.createElement("span");
    const state = entry.conflict ? "Needs review" : entry.error ? "Sync blocked" : needsSignIn ? draftSignInStatus : "Waiting to sync";
    title.textContent = `${entry.title} · page ${entry.page} · ${state}`;
    row.append(title);
    if (permitted) {
      const open = document.createElement("button");
      open.textContent = "Open annotated page";
      open.onclick = action(() => readResearchEvidence({itemId: entry.item, sha256: entry.attachment, page: entry.page}, entry.file, {keepReference: true}));
      row.append(open);
    }
    const save = document.createElement("button");
    save.textContent = "Download annotation draft";
    save.onclick = () => downloadLocal(JSON.stringify({item: entry.item, annotation: entry.id, attachment: entry.attachment,
      page: entry.page, method: entry.method, body: entry.body}, null, 2), "application/json", "metis-annotation-" + entry.id + ".json");
    row.append(save);
    return row;
  }));
}

async function replayAnnotationDrafts(active = session) {
  if (!active?.annotations || active !== session) return;
  await renderAnnotationDrafts(active);
  if (active.actor && active.actor.role !== "reader" && navigator.onLine) await active.annotations.replay();
}
el("syncAnnotations").onclick = action(() => replayAnnotationDrafts());

async function renderPdfUploads(active) {
  const entries = await active.uploads.list();
  if (session !== active) return;
  const needsSignIn = active.uploads.needsSignIn();
  const writable = active.actor && active.actor.role !== "reader" && !needsSignIn && !active.notesController.signal.aborted;
  el("queuedUploads").hidden = !entries.length;
  el("syncUploads").hidden = !writable || entries.every(entry => entry.error);
  el("uploadQueue").replaceChildren(...entries.map(entry => {
    const row = document.createElement("li");
    const title = document.createElement("span");
    const state = entry.error ? "Upload blocked: " + entry.error : needsSignIn ? draftSignInStatus : "Waiting to upload";
    title.textContent = `${entry.name} · ${entry.title} · ${state}`;
    row.append(title);
    function control(label, run) {
      const button = document.createElement("button");
      button.textContent = label;
      button.onclick = action(run);
      row.append(button);
    }
    control("Download queued PDF", () => downloadLocal(entry.bytes, "application/pdf", entry.name));
    if (writable && entry.error) control("Retry this PDF", () => active.uploads.retry(entry));
    control("Discard upload", () => { if (confirm("Discard this queued PDF upload?")) return active.uploads.discard(entry); });
    return row;
  }));
}

async function replayPdfUploads(active = session) {
  if (!active?.uploads || active !== session) return;
  await renderPdfUploads(active);
  if (active.actor && active.actor.role !== "reader" && navigator.onLine) await active.uploads.replay();
}
el("syncUploads").onclick = action(() => replayPdfUploads());

async function renderNotes(active, notice) {
  const drafts = await active.notes.drafts();
  if (active !== session) return;
  el("queuedNotes").hidden = !drafts.length;
  el("syncNotes").hidden = !active.actor || active.actor.role === "reader" || Boolean(active.noteDenied);
  el("noteQueueStatus").textContent = drafts.some(draft => draft.waitingForStorage)
    ? "Some edits are waiting for device storage. Keep this window open or download your draft." : notice;
  const list = el("noteQueue");
  list.replaceChildren();
  for (const {itemId, title, waitingForStorage} of drafts) {
    const row = document.createElement("li"), label = document.createElement("span");
    label.textContent = waitingForStorage ? title + " · Waiting for device storage" : title;
    const download = document.createElement("button");
    download.textContent = "Download note";
    download.onclick = action(async () => {
      const text = await active.notes.text(itemId);
      if (active === session) downloadLocal(text, "text/plain", "metis-note-" + itemId + ".txt");
    });
    row.append(label, download);
    list.append(row);
  }
}

function replayNotes(active = session) {
  if (!active?.notes || active !== session || !active.actor) return Promise.resolve();
  const denied = "Note sync was refused. You can download your draft.";
  if (active.actor.role === "reader" || active.noteDenied) return renderNotes(active, denied);
  if (!navigator.onLine) return renderNotes(active, "Saved on this device. Waiting to sync.");
  if (active.noteReplay) { active.noteWake = true; return active.noteReplay; }
  function status(itemId, text) {
    const label = el("noteStatus");
    if (active === session && selected?.id === itemId && !noteSession?.signal.aborted && !label.dataset.saving) label.textContent = text;
  }
  active.noteReplay = (async () => {
    let notice = "";
    do {
      active.noteWake = false;
      const drafts = await active.notes.pending();
      for (const {itemId} of drafts) {
        if (active !== session) return;
        try {
          await flushNote(active.notes, itemId, (id, update) => {
            active.notesController.signal.throwIfAborted();
            const signal = AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)]);
            return json("/notes/" + id, update === undefined ? {signal} : {
              signal, method: "PUT", body: JSON.stringify({update})
            });
          });
          status(itemId, "Note synced");
        } catch (error) {
          if (active !== session) return;
          if (error.status === 401 || error.status === 403) {
            active.noteDenied = true;
            notice = denied;
            status(itemId, "Sync rejected. Local edits are retained.");
            break;
          }
          if (error.status === 413) {
            notice = "A note exceeds the sync limit. You can download its draft.";
            status(itemId, "This draft exceeds the sync limit.");
            continue;
          }
          notice = "Notes remain on this device. Waiting to sync.";
          status(itemId, "Saved on this device");
          break;
        }
      }
    } while (active.noteWake && !notice && active === session);
    return renderNotes(active, notice);
  })().finally(() => { active.noteReplay = null; });
  return active.noteReplay;
}

async function pendingEdits(queue, sourceEdits) {
  const [references, sources] = await Promise.all([queue.list(), sourceEdits.list()]);
  return references.concat(sources).sort((left, right) => left.created - right.created);
}

async function renderQueue(message) {
  const active = session;
  const queue = edits;
  const entries = await pendingEdits(queue, active.sourceEdits);
  if (active !== session) return entries;
  el("queuedEdits").hidden = !entries.length;
  el("syncEdits").hidden = !active.actor || active.actor.role === "reader" || active.editNeedsSignIn;
  if (message !== undefined) el("queueStatus").textContent = message;
  const list = el("editQueue");
  list.replaceChildren();
  for (const entry of entries) {
    const row = document.createElement("li");
    const label = document.createElement("span");
    const description = entry.conflict ? "Needs review" : entry.error ? "Sync blocked"
      : active.editNeedsSignIn ? draftSignInStatus : "Waiting to sync";
    label.textContent = entry.title + " · " + (entry.kind === "discovery" && entry.error ? entry.error : description);
    row.append(label);
    function addButton(text, run) {
      const control = document.createElement("button");
      control.textContent = text;
      control.onclick = action(run);
      row.append(control);
    }
    if (entry.kind !== "discovery" && active.actor && active.actor.role !== "reader") {
      addButton("Open draft", () => {
        ++selection;
        inspect(entry.original, entry);
      });
    }
    addButton("Download draft", () => downloadEdit(entry));
    addButton("Discard", async () => {
      if (!confirm("Discard the pending edit for " + entry.title + "?")) return;
      const store = entry.kind === "discovery" ? active.sourceEdits : queue;
      const removed = await store.remove(entry);
      if (removed && entry.kind === "discovery") finishSourceSave(active, entry.id);
      if (removed && selectedEdit?.key === entry.key) {
        el("inspector").hidden = true;
        noteSession?.abort();
        selected = null;
        selectedEdit = null;
      }
      await renderQueue();
      if (removed && entry.method === "PUT") {
        void replayPdfUploads(active).catch(() => {});
        void organization.sync(active)?.catch(() => {});
      }
    });
    list.append(row);
  }
  return entries;
}

function finishSourceSave(active, id, receipt, error) {
  const finish = active.sourceSaves.get(id);
  if (!error) active.sourceSaves.delete(id);
  finish?.(receipt, error);
}

async function refreshRemoteEdit(active, {id, synced, receipt}) {
  if (active !== session || !edits) return;
  const shown = selectedEdit;
  const entries = await renderQueue();
  if (active !== session) return;
  if (active.sourceSaves.has(id)) {
    const pending = entries.find(entry => entry.id === id);
    if (receipt || pending?.error || !pending) finishSourceSave(active, id, receipt, pending?.error);
  }
  if (synced && active === session) {
    void replayPdfUploads(active).catch(() => {});
    void organization.sync(active)?.catch(() => {});
  }
  function stillShowingDraft() {
    return active === session && active.actor && shown?.id === id && selectedEdit === shown && !saving;
  }
  if (!stillShowingDraft()) return;
  const pending = entries.find(entry => entry.id === id);
  const reopen = "This draft changed in another window. Reopen it to see the latest version.";
  if (shown.conflict) {
    if (pending?.key !== shown.key) el("editStatus").textContent = reopen;
    return;
  }
  if (pending) {
    showEdit(pending);
    return;
  }
  const record = synced ? await json("/items/" + id, {
    signal: AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)])
  }).catch(() => null) : shown.original;
  if (!stillShowingDraft()) return;
  if (el("noteStatus").dataset.saving || el("pdfFile").files.length ||
    document.activeElement?.closest("#notes, #attachPdf, #research")) {
    el("editStatus").textContent = reopen;
    return;
  }
  if (record?.revision) inspect(record, null, false);
  else if (!synced) closeInspector();
  else el("editStatus").textContent = reopen;
}

async function sendSourceSave(active, entry) {
  const signal = () => AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)]);
  const validReceipt = receipt => typeof receipt?.id === "string" && typeof receipt.created === "boolean";
  try {
    const receipt = await json(entry.catalogue ? "/discovery/save" : "/capture", {method: "POST", body: entry.body,
      headers: {"idempotency-key": entry.key}, signal: signal()});
    if (!validReceipt(receipt)) throw new Error("The library did not return a save receipt.");
    return receipt;
  } catch (error) {
    active.notesController.signal.throwIfAborted();
    const temporary = temporaryDraftError(error);
    if (!temporary && !(entry.catalogue && [400, 410].includes(error.status))) throw error;
    const receipt = await json("/receipts/" + entry.key, {signal: signal()}).catch(lookup => {
      if ([401, 403].includes(lookup.status) || (!temporary && temporaryDraftError(lookup))) throw lookup;
      throw error;
    });
    if (!validReceipt(receipt)) throw error;
    return receipt;
  }
}

function replayEdits(retryBlocked = false) {
  if (!edits || !session?.actor || session.actor.role === "reader" || session.editNeedsSignIn) return Promise.resolve();
  const active = session;
  if (active.editReplay) return active.editReplay;
  const queue = edits;
  active.editReplay = (async () => {
    const entries = await pendingEdits(queue, active.sourceEdits);
    let changed = false, editedReference = false, notice = "";
    for (const entry of entries) {
      if (active !== session) return;
      if (entry.conflict || (entry.error && !retryBlocked)) continue;
      const path = "/items/" + entry.id;
      const store = entry.kind === "discovery" ? active.sourceEdits : queue;
      const outcome = await store.withPending(entry, retryBlocked, async ({acknowledge, block, deferUntil, retryAt}) => {
        if (active !== session) return;
        if (retryAt > Date.now()) return;
        let receipt;
        try {
          if (entry.kind === "discovery") receipt = await sendSourceSave(active, entry);
          else await json(path, {method: entry.method, body: entry.body, headers: {"idempotency-key": entry.key},
            signal: AbortSignal.any([active.notesController.signal, AbortSignal.timeout(10000)])});
        } catch (error) {
          if (active !== session) return;
          if (active.resumeDraftsAfterSignIn && draftNeedsSignIn(error)) {
            active.editNeedsSignIn = true;
            return {pause: draftSignInStatus + "."};
          }
          if (temporaryDraftError(error)) {
            if (error.retryAfter > 0) await deferUntil(Date.now() + error.retryAfter * 1000);
            return {pause: "Edits remain on this device. Sync will retry when the library is reachable."};
          }
          const conflict = error.details?.fields ? error.details : null;
          if (await block(error.message, conflict) && active === session) {
            if (entry.kind === "discovery") finishSourceSave(active, entry.id, null, error.message);
            else if (selectedEdit?.key === entry.key) showEdit({...entry, error: error.message, conflict});
          }
          if (error.status === 401 || error.status === 403) {
            return {pause: "Sync was refused. You can download your draft."};
          }
          return;
        }
        if (active !== session) return;
        const saved = await acknowledge(receipt && {id: receipt.id, created: receipt.created});
        if (saved && receipt) finishSourceSave(active, entry.id, receipt);
        return {saved};
      });
      if (outcome?.pause) { notice = outcome.pause; break; }
      if (!outcome?.saved) continue;
      changed = true;
      editedReference ||= entry.kind !== "discovery";
      if (selectedEdit?.key === entry.key) {
        try {
          const current = await json(path, {signal: AbortSignal.timeout(10000)});
          if (selectedEdit?.key === entry.key) inspect(current);
        } catch {
          if (selectedEdit?.key === entry.key) {
            el("inspector").hidden = true;
            noteSession?.abort();
            selected = null;
            libraryEvents?.focus(null);
            selectedEdit = null;
          }
        }
      }
    }
    if (active !== session) return;
    if (changed) {
      try { await browse(false, !editedReference); } catch {}
      if (active !== session) return;
      el("status").textContent = "Reference saved.";
      void replayPdfUploads(active).catch(() => {});
      void organization.sync(active)?.catch(() => {});
    }
    await renderQueue(notice);
  })().finally(() => { active.editReplay = null; });
  return active.editReplay;
}

async function saveReference() {
  if (saving || !selected) return;
  if (selectedEdit && !selectedEdit.conflict) return;
  const record = selected;
  const pending = selectedEdit;
  const baseRevision = pending?.conflict?.revision ?? record.revision;
  const previousPatch = pending ? JSON.parse(pending.body) : null;
  const review = previousPatch ? new Set([...Object.keys(previousPatch.fields ?? {}), ...(previousPatch.removeFields ?? [])]) : null;
  const {data, fields, removeFields} = metadata.read(record.data, review);
  if (!data.title || !data.type) return;
  if (record.revision && !Object.keys(fields).length && !removeFields.length) return;
  const method = record.revision ? "PATCH" : "PUT";
  const body = JSON.stringify(record.revision
    ? {baseRevision, fields, ...(removeFields.length && {removeFields})}
    : {baseRevision, data});
  const original = {id: record.id, revision: record.revision, data: {...metadata.snapshot(record.data),
    ...(record.data.attachments && {attachments: record.data.attachments})}};
  const entry = {id: record.id, title: data.title, original, method, body, key: crypto.randomUUID(), created: Date.now()};
  saving = true;
  el("saveReference").disabled = true;
  try {
    if (!await edits.stage(entry, pending?.key)) {
      await renderQueue("This reference has a draft in another tab. Open that draft to continue.");
      return;
    }
    if (selected === record) {
      showEdit(entry);
      void organization.memberships(record).catch(() => {});
    }
    await replayEdits();
    // A sync already running may have taken its queue snapshot before this edit was staged.
    if (selectedEdit?.key === entry.key && !selectedEdit.error) await renderQueue();
  } finally {
    saving = false;
    if (selected === record && !selectedEdit) el("saveReference").disabled = false;
    if (selected !== record && selected && !selectedEdit && session.actor.role !== "reader") el("saveReference").disabled = false;
  }
}
el("edit").onsubmit = action(saveReference);
el("useDraft").onclick = action(saveReference);
el("reloadReference").onclick = action(async () => {
  const entry = selectedEdit;
  if (!entry?.conflict) return;
  const current = await json("/items/" + entry.id);
  if (selectedEdit?.key !== entry.key) return;
  if (!await edits.remove(entry)) throw new Error("The draft changed in another tab. Open it from the pending list.");
  inspect(current);
  await renderQueue();
});
el("syncEdits").onclick = action(() => replayEdits(true));
el("syncNotes").onclick = action(() => replayNotes());
window.addEventListener("online", action(() => replayEdits()));
window.addEventListener("online", action(() => replayNotes()));
window.addEventListener("online", action(() => replayAnnotationDrafts()));
window.addEventListener("online", action(() => replayPdfUploads()));
window.addEventListener("online", action(() => bibliography.replay()));
window.addEventListener("online", action(() => organization.sync()));
setInterval(() => {
  if (!navigator.onLine) return;
  retryPendingDesktopReference();
  void replayEdits().catch(() => {});
  void replayNotes().catch(() => {});
}, 5000);
el("cite").onclick = action(async () => {
  const record = selected;
  const {styleVersion, localeVersion} = await json("/citations/styles");
  const transfer = await post("/citations/export", {version: 1, style: "apa", locale: "en-US", styleVersion,
    localeVersion, clusters: [{id: crypto.randomUUID(), references: [{id: record.id}]}]});
  const result = await post("/citations/render", transfer);
  if (selected === record) {
    el("citation").textContent = [result.citations[0].text, ...result.bibliography].join("\n\n");
    el("citationMarker").value = transfer.marker;
    el("portableCitation").hidden = false;
  }
});

async function copyMarkers(field, status) {
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent = "Citation markers copied.";
  } catch {
    field.focus();
    field.select();
    status.textContent = "Citation markers selected. Use your device’s copy shortcut.";
  }
}

el("copyCitationMarker").onclick = () => copyMarkers(el("citationMarker"), el("status"));
el("openCitationTransfer").onclick = () => el("citationTransferDialog").showModal();
el("closeCitationTransfer").onclick = () => el("citationTransferDialog").close();
el("copyLinkedMarkers").onclick = () => copyMarkers(el("citationMarkers"), el("citationTransferStatus"));
el("citationMarkers").oninput = () => {
  el("copyLinkedMarkers").hidden = true;
  el("relinkedBibliography").hidden = true;
  el("citationTransferStatus").textContent = "";
};
el("citationTransferForm").onsubmit = async event => {
  event.preventDefault();
  const field = el("citationMarkers"), dialog = el("citationTransferDialog"), status = el("citationTransferStatus");
  const input = field.value, markers = input.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!markers.length) { status.textContent = "Paste at least one citation marker."; return; }
  const submit = event.currentTarget.querySelector("button");
  submit.disabled = true;
  el("copyLinkedMarkers").hidden = true;
  el("relinkedBibliography").hidden = true;
  status.textContent = "Relinking citations…";
  try {
    const {sources, bibliography, occurrences} = await post("/citations/relink", {markers});
    if (!dialog.open || field.value !== input) return;
    const linked = sources.filter(source => source.status === "linked").length;
    const ambiguous = sources.filter(source => source.status === "ambiguous").length;
    status.textContent = `Linked ${linked} · Embedded ${sources.length - linked - ambiguous} · Ambiguous ${ambiguous}`;
    field.value = occurrences.map(entry => entry.marker).join("\n");
    el("relinkedEntries").replaceChildren(...bibliography.map(entry => {
      const row = document.createElement("li");
      row.textContent = entry;
      return row;
    }));
    el("relinkedBibliography").hidden = !bibliography.length;
    el("copyLinkedMarkers").hidden = false;
  } catch (error) {
    if (dialog.open && field.value === input) status.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
};

if (window.metisDesktop) {
  const desktop = window.metisDesktop;
  try { pendingDesktopReference = readDesktopReferenceLink(sessionStorage.getItem(pendingDesktopReferenceKey)); } catch {}
  async function receiveDesktopReference() {
    const link = await desktop.takeReferenceLink();
    if (!link) return;
    pendingDesktopReference = link;
    try { sessionStorage.setItem(pendingDesktopReferenceKey, desktopReferenceLinkUrl(link)); } catch {}
    if (!el("workspace").hidden) await openPendingDesktopReference();
  }
  desktop.onReferenceLink(() => void receiveDesktopReference().catch(error => { el("status").textContent = error.message; }));
  const template = el("desktopWorkspaceTemplate");
  template.replaceWith(template.content);
  const dialog = el("desktopWorkspace"), issue = el("desktopWorkspaceStatus");
  const open = el("connectDesktopWorkspace"), institution = el("connectDesktopInstitution"), useLocal = el("useDesktopLocal");
  const form = el("desktopWorkspaceForm");
  let signingIn = false;
  el("desktopWorkspaceButton").hidden = false;
  el("connection").hidden = true;
  el("desktopWorkspaceButton").onclick = () => {
    if (pendingDesktopReference?.origin) {
      el("desktopOrigin").value = pendingDesktopReference.origin;
      el("desktopLibrary").value = pendingDesktopReference.library;
    }
    dialog.showModal();
  };
  el("closeDesktopWorkspace").onclick = () => dialog.close();
  dialog.onclose = () => {
    if (signingIn) void desktop.cancelInstitution().catch(() => {});
    el("desktopToken").value = "";
    issue.textContent = "";
  };
  const switchLibrary = work => async event => {
    event.preventDefault();
    if (open.disabled) return;
    open.disabled = institution.disabled = useLocal.disabled = true;
    issue.textContent = "";
    try { await work(); location.reload(); }
    catch (error) { if (dialog.open) issue.textContent = error.message; }
    finally { open.disabled = institution.disabled = useLocal.disabled = false; }
  };
  const workspaceAddress = () => ({origin: el("desktopOrigin").value.trim(), library: el("desktopLibrary").value.trim().toLowerCase(),
    remember: el("desktopRemember").checked});
  form.onsubmit = switchLibrary(() => desktop.connectWorkspace({...workspaceAddress(), token: el("desktopToken").value.trim()}));
  institution.onclick = switchLibrary(async () => {
    if (!form.reportValidity()) throw new Error("Enter the shared library address and ID.");
    signingIn = true;
    issue.textContent = "Complete sign-in in your system browser, then return to Metis.";
    try { await desktop.connectInstitution(workspaceAddress()); }
    finally { signingIn = false; }
  });
  useLocal.onclick = switchLibrary(() => desktop.useLocalWorkspace());
  try {
    await receiveDesktopReference();
    const credentials = await desktop.session();
    if (credentials.origin) {
      el("libraryLocation").textContent = new URL(credentials.origin).host;
      el("desktopOrigin").value = credentials.origin;
      el("desktopLibrary").value = credentials.library;
      useLocal.hidden = false;
    }
    await connectLibrary(credentials.library, credentials);
    if (!credentials.origin && session?.actor && desktop.researchSettings) {
      desktopResearchControl(desktop, () => refreshResearchCapabilities(session));
    }
    if (!credentials.origin && desktop.onZoteroMenu) {
      zoteroImportDialog(desktop, () => Promise.all([browse(false, true), organization.load()]));
    }
    if (credentials.warning) el("status").textContent = credentials.warning;
  } catch { el("status").textContent = "Unable to open the desktop library."; }
} else {
  void (async () => {
    const response = await fetch("/auth/session");
    if (!response.ok) return;
    const existing = await response.json();
    el("institutionSignIn").hidden = !existing.enabled;
    el("memberSubjectLabel").hidden = !existing.enabled;
    const returnStatus = new URL(location.href).searchParams.get("signIn");
    if (returnStatus) {
      history.replaceState(null, "", "/" + location.hash);
      el("status").textContent = returnStatus === "denied" ? "This institutional account has no access to the library."
        : "Institutional sign-in could not be completed. Try again.";
    } else if (existing.member && !session) {
      el("scope").value = existing.library;
      await connectLibrary(existing.library, existing);
    }
  })().catch(() => {});
}

function researchModeChanged() {
  const extract = el("researchMode").value === "extract";
  el("researchQuestionLabel").hidden = extract;
  el("runResearch").textContent = extract ? "Extract text" : "Run analysis";
}

el("researchMode").onchange = researchModeChanged;

el("pinResearchPdf").onclick = () => {
  const file = el("researchFile").selectedOptions[0];
  if (selected && file) el("researchState").textContent = research.pin({itemId: selected.id, sha256: file.value,
    title: selected.data.title, name: file.textContent});
};

function stopInlineResearch() {
  researchJob?.request.abort();
  researchJob = null;
}

el("researchForm").onsubmit = async event => {
  event.preventDefault();
  const record = selected;
  const submit = el("runResearch");
  if (!record || submit.disabled) return;
  const id = crypto.randomUUID(), request = new AbortController();
  const {signal} = request, status = el("researchState"), cancel = el("cancelResearch");
  const mode = el("researchMode").value;
  const body = JSON.stringify({mode, question: mode === "extract" ? undefined : el("researchQuestion").value,
    sources: [{itemId: record.id, sha256: el("researchFile").value}]});
  submit.disabled = true;
  cancel.disabled = false;
  el("findings").replaceChildren();
  el("reviewInlineMetadata").hidden = true;
  status.textContent = "Submitting…";
  researchJob = {id, request};
  const waiting = () => { status.textContent = researchReconnectMessage; };
  try {
    const initial = await requestResearch(signal => json("/jobs", {method: "POST", signal, body, headers: {"idempotency-key": id}}), {signal, waiting});
    const job = await followResearchJob(json, initial, {signal, waiting, update(job) {
      cancel.hidden = false;
      status.textContent = researchJobStatus(job);
    }});
    renderResearchResult({job, status, findings: el("findings"), openPage: readResearchEvidence, openSavedNote: openResearchNote,
      review: el("reviewInlineMetadata"), reviewMetadata: result => reviewMetadata(result, record.id), saveEvidence: saveResearchEvidence});
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  } finally {
    if (researchJob?.id === id) {
      researchJob = null;
      submit.disabled = false;
      cancel.hidden = true;
    }
  }
};
el("cancelResearch").onclick = async event => {
  const control = event.currentTarget, job = researchJob;
  if (!job || control.disabled) return;
  control.disabled = true;
  job.cancelKey ??= crypto.randomUUID();
  try { await json("/jobs/" + job.id, {method: "DELETE", signal: job.request.signal, headers: {"idempotency-key": job.cancelKey}}); }
  catch (error) {
    if (researchJob === job) {
      el("researchState").textContent = error.message;
      control.disabled = false;
    }
  }
};

async function listMembers() {
  const {members} = await json("/members");
  const list = el("memberList");
  list.replaceChildren();
  for (const member of members) {
    const row = document.createElement("li");
    row.append(document.createTextNode(member.name + " · " + member.role + (member.institutional ? " · Institution" : "")));
    if (member.revokedAt || (member.expiresAt && member.expiresAt <= Date.now())) {
      row.append(document.createTextNode(member.revokedAt ? " · Revoked" : " · Expired"));
    } else {
      const revoke = document.createElement("button");
      revoke.textContent = "Revoke " + member.name;
      revoke.onclick = teamAction(async () => {
        if (!confirm("Revoke access for " + member.name + "?")) return;
        await json("/members/" + member.id, {method: "DELETE"});
        await listMembers();
      });
      row.append(revoke);
    }
    list.append(row);
  }
}
function teamAction(run) {
  return async event => {
    event.preventDefault();
    el("teamStatus").textContent = "";
    try { await run(); }
    catch (error) { el("teamStatus").textContent = error.message; }
  };
}
el("team").onclick = teamAction(async () => {
  el("agentOrigin").value = session.origin ?? location.origin;
  el("agentLibrary").value = session.base.split("/").at(-1);
  el("agentMcpEndpoint").value = session.actor.mcpEndpoint ?? "";
  el("agentMcpLabel").hidden = !session.actor.mcpEndpoint;
  el("teamDialog").showModal();
  await listMembers();
});
el("closeTeam").onclick = () => el("teamDialog").close();
el("teamDialog").onclose = () => {
  el("issuedToken").value = "";
  el("issuedCredential").hidden = true;
  el("researchPolicy").open = false;
};
function showResearchUsage(usage) {
  const attempts = usage.limit === null ? String(usage.attempts) : usage.attempts + " of " + usage.limit;
  el("inferenceUsage").textContent = attempts + " inference requests admitted today. Resets at "
    + new Date(usage.resetsAt).toLocaleString();
}
async function loadResearchPolicy() {
  const {policy, usage} = await json("/research/policy");
  el("inferenceAccess").value = policy.inference;
  el("externalDiscovery").checked = policy.externalDiscovery;
  el("dailyRequests").value = policy.dailyRequests ?? "";
  showResearchUsage(usage);
  el("researchPolicyForm").hidden = false;
}
el("researchPolicy").ontoggle = async event => {
  if (!event.currentTarget.open) return;
  el("researchPolicyForm").hidden = true;
  el("researchPolicyStatus").textContent = "";
  try { await loadResearchPolicy(); }
  catch (error) { el("researchPolicyStatus").textContent = error.message; }
};
let policyAttempt;
el("researchPolicyForm").onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector("button"), status = el("researchPolicyStatus");
  if (submit.getAttribute("aria-disabled") === "true") return;
  const active = session, limit = el("dailyRequests");
  const body = JSON.stringify({inference: el("inferenceAccess").value, externalDiscovery: el("externalDiscovery").checked,
    dailyRequests: limit.value === "" ? null : limit.valueAsNumber});
  if (policyAttempt?.body !== body) policyAttempt = {body, key: crypto.randomUUID()};
  submit.setAttribute("aria-disabled", "true");
  status.textContent = "";
  try {
    await json("/research/policy", {method: "PUT", body, headers: {"idempotency-key": policyAttempt.key}});
    policyAttempt = null;
    const updated = await refreshResearchCapabilities(active).catch(() => null);
    if (updated?.usage && session === active) showResearchUsage(updated.usage);
    status.textContent = "Research policy saved.";
  } catch (error) { status.textContent = error.message; }
  finally { submit.removeAttribute("aria-disabled"); }
};
el("addMember").onsubmit = teamAction(async () => {
  const form = el("addMember");
  const submit = form.querySelector("button");
  submit.disabled = true;
  try {
    const subject = el("memberSubject").value;
    const member = await post("/members", {name: el("memberName").value, role: el("memberRole").value, ...(subject && {subject})});
    el("issuedToken").value = member.token ?? "";
    el("issuedCredential").hidden = !member.token;
    if (member.token) el("issuedToken").select();
    else el("teamStatus").textContent = "Institutional access granted.";
    form.reset();
    await listMembers();
  } finally { submit.disabled = false; }
});

el("discover").onclick = () => el("discoveryDialog").showModal();
function closeDiscovery(event) {
  event.preventDefault();
  if (discoveryRequest) {
    stopDiscovery();
    el("discoveryStatus").textContent = "";
  }
  el("discoveryDialog").close();
}
el("closeDiscovery").onclick = closeDiscovery;
el("discoveryDialog").addEventListener("cancel", closeDiscovery);
let discoveryRequest, discoveryJob;
function stopDiscovery() {
  discoveryRequest?.abort();
  discoveryRequest = discoveryJob = undefined;
  el("cancelDiscovery").hidden = true;
  el("searchCatalogues").disabled = el("searchQuestion").disabled = false;
}
function resetDiscovery() {
  stopDiscovery();
  if (el("discoveryDialog").open) el("discoveryDialog").close();
  el("findSources").reset();
  el("askSources").reset();
  el("discoveryStatus").textContent = "";
  el("discoveryResults").replaceChildren();
  el("discoveryTerms").replaceChildren();
  el("discoverySearches").hidden = true;
}
async function showDiscovery(run) {
  if (discoveryRequest) return;
  const request = discoveryRequest = new AbortController();
  const {signal} = request;
  const active = session;
  const status = el("discoveryStatus"), results = el("discoveryResults");
  const searches = el("discoverySearches"), terms = el("discoveryTerms");
  active.sourceSaves.clear();
  results.replaceChildren();
  terms.replaceChildren();
  searches.hidden = true;
  el("searchCatalogues").disabled = el("searchQuestion").disabled = true;
  try {
    const response = await run(status, signal);
    if (!response || signal.aborted || session !== active) return;
    if (response.searches) {
      for (const search of response.searches) {
        const term = document.createElement("li");
        term.textContent = search.query + (search.state === "unavailable" ? " (unavailable)" : "");
        terms.append(term);
      }
      searches.hidden = false;
    }
    for (const {data, evidence, sources, offer} of response.results) {
      const row = document.createElement("li");
      const source = document.createElement("a");
      source.href = data.URL;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      source.textContent = data.title;
      const metadata = document.createElement("p");
      const citation = [data["container-title"], data.issued?.["date-parts"]?.[0]?.[0]].filter(Boolean).join(" · ");
      if (citation) metadata.append(citation);
      appendCatalogueLinks(metadata, sources ?? [evidence], "");
      row.append(source, metadata);
      if (active.actor.role !== "reader") {
        const save = document.createElement("button");
        save.textContent = "Save to library";
        const key = crypto.randomUUID();
        save.onclick = async () => {
          if (session !== active) return;
          const entry = {id: "discovery:" + key, kind: "discovery", key, title: data.title, catalogue: Boolean(offer),
            body: JSON.stringify(offer ? {data, evidence, sources, offer} : data), created: Date.now()};
          save.disabled = true;
          active.sourceSaves.set(entry.id, (result, error) => {
            if (session !== active) return;
            if (!result) {
              save.textContent = error ? "Save blocked" : "Save to library";
              save.disabled = Boolean(error);
              if (error) status.textContent = error;
              return;
            }
            save.textContent = result.created ? "Saved" : "Already in library";
            const open = document.createElement("button");
            open.textContent = "Open reference";
            open.onclick = action(() => {
              if (session !== active) return;
              el("discoveryDialog").close();
              return openReference(result.id);
            });
            row.append(open);
          });
          try {
            if (!await active.sourceEdits.stage(entry)) throw new Error("This source already has a pending save.");
          } catch (error) {
            if (session !== active) return;
            finishSourceSave(active, entry.id);
            status.textContent = error.message;
            return;
          }
          if (session !== active) return;
          if (active.sourceSaves.has(entry.id)) save.textContent = "Queued";
          void renderQueue().catch(() => {});
          if (navigator.onLine) void replayEdits().catch(() => {});
        };
        row.append(save);
      }
      results.append(row);
    }
    status.textContent = response.results.length ? "" : "No matching sources.";
    const unavailable = new Set([...(response.unavailable ?? []), ...(response.searches?.flatMap(search => search.unavailable ?? []) ?? [])]);
    if (unavailable.size || response.searches?.some(search => search.state === "unavailable")) {
      const names = [...unavailable].map(source => ({crossref: "Crossref", datacite: "DataCite"})[source]).filter(Boolean);
      const partial = names.length ? "Some searches could not reach " + names.join(" or ") + "." : "Some catalogue searches were unavailable.";
      status.textContent = [status.textContent, partial].filter(Boolean).join(" ");
    }
  } catch (error) { if (!signal.aborted) status.textContent = error.message; }
  finally {
    if (discoveryRequest === request) stopDiscovery();
  }
}

el("findSources").onsubmit = event => {
  event.preventDefault();
  const input = el("sourceQuery").value.trim();
  const key = /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(input) ? "doi" : "q";
  return showDiscovery((status, signal) => {
    status.textContent = "Searching catalogues…";
    return json("/discovery?" + new URLSearchParams({[key]: input}), {signal});
  });
};
el("askSources").onsubmit = event => {
  event.preventDefault();
  const question = el("discoveryQuestion").value.trim();
  return showDiscovery(async (status, signal) => {
    const id = crypto.randomUUID(), body = JSON.stringify({mode: "discover", question});
    const waiting = () => { status.textContent = researchReconnectMessage; };
    status.textContent = "Submitting your question…";
    const initial = await requestResearch(signal => json("/jobs", {method: "POST", signal, body, headers: {"idempotency-key": id}}), {signal, waiting});
    signal.throwIfAborted();
    discoveryJob = {id, cancelKey: crypto.randomUUID()};
    el("cancelDiscovery").disabled = false;
    const job = await followResearchJob(json, initial, {signal, waiting, interval: 700, update(job) {
      el("cancelDiscovery").hidden = false;
      status.textContent = job.retryAt ? researchJobStatus(job) : job.state === "queued" ? "Search queued…" : "Finding sources…";
    }});
    if (job.state === "succeeded") return job.result;
    status.textContent = job.error ?? "Search cancelled.";
  });
};
el("cancelDiscovery").onclick = async () => {
  const cancel = el("cancelDiscovery"), job = discoveryJob;
  if (!job) return;
  cancel.disabled = true;
  try { await json("/jobs/" + job.id, {method: "DELETE", signal: discoveryRequest?.signal, headers: {"idempotency-key": job.cancelKey}}); }
  catch (error) {
    if (discoveryJob === job) {
      el("discoveryStatus").textContent = error.message;
      cancel.disabled = false;
    }
  }
};
