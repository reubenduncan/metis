const metadataLimit = 512 * 1024;
const fileLimit = 32 * 1024 * 1024;
const uuid = "[a-f0-9-]{36}";
const digestPattern = /^[a-f0-9]{64}$/;
const cachedPath = new RegExp(`^/(?:session|research/capabilities|collections|items(?:/${uuid}(?:/collections|/annotations)?)?)(?:\\?.*)?$`);
const researchHistory = /^\/jobs(?:\?after=[^&]+)?$/;
const researchJob = new RegExp(`^/jobs/${uuid}$`);
const offlineResearchModes = new Set(["analyse", "summarise", "find", "parse"]);
const itemView = new RegExp(`^/items/${uuid}$`);
const pdfView = new RegExp(`^/items/${uuid}/(annotations|link)$`);
const annotationLink = new RegExp(`^/annotation-links/([a-f0-9]{64})/(${uuid})$`);
const viewLimits = {reference: 8, link: 8, focusedPage: 8, page: 16};

function validCursor(cursor) {
  return typeof cursor === "string" && /^(?:0|[1-9]\d{0,18})$/.test(cursor) && BigInt(cursor) <= 9223372036854775807n;
}

export function cacheableLibraryRead(path, method) {
  return (!method || method === "GET") && (cachedPath.test(path) || researchHistory.test(path) || researchJob.test(path));
}

export function libraryReadUnavailable(error) {
  return error instanceof TypeError || [502, 503, 504].includes(error.status);
}

function keptView(path) {
  if (itemView.test(path)) return {kind: "reference"};
  const annotation = annotationLink.exec(path);
  if (annotation) return {kind: "link", digest: annotation[1], annotations: true, annotationId: annotation[2]};
  if (!path.startsWith("/items/")) return;
  const url = new URL(path, location.origin);
  const view = pdfView.exec(url.pathname);
  const digest = url.searchParams.get("attachment");
  if (!view || !digestPattern.test(digest ?? "")) return;
  if (view[1] === "link") return {kind: "link", digest};
  return {kind: url.searchParams.has("focus") ? "focusedPage" : "page", digest, annotations: true};
}

function cachedRequestPath(request) {
  const url = new URL(request.url);
  return url.pathname.slice("/_offline".length) + url.search;
}

function withoutDeletedAnnotations(value, deleted) {
  if (!value || !deleted.size) return value;
  if (deleted.has(value.resolved?.annotation?.id)) return {error: "The linked annotation is unavailable in this library"};
  if (value.savedEvidence?.some(note => !note.deleted && deleted.has(note.id))) {
    return {...value, savedEvidence: value.savedEvidence.map(note => deleted.has(note.id)
      ? {...note, revision: deleted.get(note.id), deleted: true} : note)};
  }
  if (!Array.isArray(value.annotations)) return value;
  const focusedDeleted = deleted.has(value.focusedAnnotation?.id);
  if (!focusedDeleted && !value.annotations.some(mark => deleted.has(mark.id))) return value;
  return {...value, annotations: value.annotations.filter(mark => !deleted.has(mark.id)),
    ...(focusedDeleted && {focusedAnnotation: null})};
}

async function savedAnnotationFocus(path, read) {
  const url = new URL(path, location.origin);
  const focus = url.searchParams.get("focus");
  if (!focus || !url.pathname.endsWith("/annotations") || !url.searchParams.has("page") || url.searchParams.has("after")) return;
  url.searchParams.delete("focus");
  const first = await read(url.pathname + url.search);
  if (!first) return;
  let page = first, after, focusedAnnotation;
  while (page) {
    focusedAnnotation = page.annotations.find(mark => mark.id === focus);
    if (focusedAnnotation || !page.next || (after && page.next <= after)) break;
    after = page.next;
    url.searchParams.set("after", after);
    page = await read(url.pathname + url.search);
  }
  return {...first, focusedAnnotation: focusedAnnotation ?? null};
}

export function hostedCache(scope) {
  const metadata = "metis-shared-metadata-" + scope;
  const files = "metis-shared-files-" + scope;
  const history = "metis-shared-research-history-" + scope;
  const research = "metis-shared-research-" + scope;
  const views = "metis-shared-pdf-views-" + scope + "-";
  const events = "metis-shared-events-" + scope;
  const annotationWrites = "metis-shared-annotation-writes-" + scope;
  const key = path => new URL("/_offline" + path, location.origin).href;
  const cursorKey = key("/changes/head");
  const fileKey = digest => key("/pdf/" + digest);
  const viewName = digest => views + digest;
  const referenceWrite = path => metadata + ":" + path;
  const cacheName = path => researchHistory.test(path) ? history : researchJob.test(path) ? research : metadata;
  const includesAnnotations = path => researchJob.test(path) || keptView(path)?.annotations;
  let invalidated = false;
  const annotationReads = new Set();

  async function retain(name, path, response, limit) {
    if (invalidated) return;
    await navigator.locks.request(name, async () => {
      if (invalidated) return;
      const cache = await caches.open(name);
      await cache.delete(path);
      const keys = await cache.keys();
      for (const entry of keys.slice(0, Math.max(0, keys.length + 1 - limit))) await cache.delete(entry);
      await cache.put(path, response);
    });
  }

  async function keptDigests() {
    const entries = await (await caches.open(files)).keys();
    return entries.map(entry => cachedRequestPath(entry).slice("/pdf/".length));
  }

  async function keptResponse(path) {
    const view = keptView(path);
    if (!view || invalidated) return;
    const digests = await keptDigests();
    for (const digest of digests) {
      if (view.digest && view.digest !== digest) continue;
      const name = viewName(digest);
      if (!await caches.has(name)) continue;
      const result = await (await caches.open(name)).match(key(path));
      if (result) return result;
    }
  }

  async function retainView(cache, path, response, kind) {
    const address = key(path);
    // A focused page or a reference link keeps its own allowance as someone reads more pages.
    const matching = (await cache.keys()).filter(entry => entry.url !== address && keptView(cachedRequestPath(entry))?.kind === kind);
    await cache.delete(address);
    await cache.put(address, response);
    for (const entry of matching.slice(0, Math.max(0, matching.length + 1 - viewLimits[kind]))) await cache.delete(entry);
  }

  function encode(data) {
    const value = JSON.stringify(data);
    return new Blob([value]).size <= metadataLimit ? value : undefined;
  }

  async function updateViews(path, data, view) {
    await navigator.locks.request(files, async () => {
      if (invalidated) return;
      const digests = await keptDigests();
      for (const digest of digests) {
        if (view.digest && digest !== view.digest) continue;
        const name = viewName(digest);
        // An ordinary reference read only refreshes records already saved with a kept PDF.
        if (!view.digest && !await caches.has(name)) continue;
        const cache = await caches.open(name);
        if (view.digest || (await cache.keys(key(path))).length) {
          await retainView(cache, path, new Response(data), view.kind);
        }
      }
    });
  }

  async function save(path, data) {
    if (invalidated) return;
    const name = cacheName(path);
    if (name === research && (data?.state !== "succeeded" || !offlineResearchModes.has(data.input?.mode) ||
      !Array.isArray(data.result?.findings))) return;
    const view = keptView(path);
    const value = encode(data);
    if (value === undefined && !view) return;
    const current = value ?? "null";
    try { await retain(name, key(path), new Response(current), name === history ? 4 : name === research ? 16 : 256); }
    finally { if (view) await updateViews(path, current, view); }
  }

  async function load(path) {
    if (invalidated) return;
    const cache = await caches.open(cacheName(path));
    async function read(path) {
      if (invalidated) return;
      const response = await cache.match(key(path)) ?? await keptResponse(path);
      const value = await response?.json();
      if (!invalidated) return value;
    }
    const value = await read(path);
    return value === undefined ? savedAnnotationFocus(path, read) : value ?? undefined;
  }

  async function removeDeletedFromViews(name, byDigest) {
    if (invalidated || !await caches.has(name)) return;
    const cache = await caches.open(name);
    for (const request of await cache.keys()) {
      const view = keptView(cachedRequestPath(request));
      const deleted = byDigest.get(view?.digest);
      if (!view?.annotations || !deleted || (view.annotationId && !deleted.has(view.annotationId))) continue;
      const response = await cache.match(request);
      const saved = await response?.json();
      const current = withoutDeletedAnnotations(saved, deleted);
      if (current !== saved) await cache.put(request, new Response(JSON.stringify(current)));
    }
  }

  async function removeDeletedFromResearch(deleted) {
    if (invalidated || !await caches.has(research)) return;
    const cache = await caches.open(research);
    for (const request of await cache.keys()) {
      const saved = await (await cache.match(request))?.json();
      const current = withoutDeletedAnnotations(saved, deleted);
      if (current !== saved) await cache.put(request, new Response(JSON.stringify(current)));
    }
  }

  async function savedCursor() {
    if (invalidated || !await caches.has(events)) return;
    const response = await (await caches.open(events)).match(cursorKey);
    const cursor = await response?.text();
    if (!invalidated && validCursor(cursor)) return cursor;
  }

  async function hasAnnotationViews() {
    if (await caches.has(research)) return true;
    for (const name of await caches.keys()) {
      if (name !== metadata && !name.startsWith(views)) continue;
      const requests = await (await caches.open(name)).keys();
      if (requests.some(entry => keptView(cachedRequestPath(entry))?.annotations)) return true;
    }
    return false;
  }

  async function keepRecords(cache, recent, records) {
    for (const record of records) {
      const path = "/items/" + record.id;
      const current = await recent.match(key(path));
      if (current) await retainView(cache, path, current, "reference");
      else if (!(await cache.keys(key(path))).length) {
        const value = encode(record);
        if (value !== undefined) await retainView(cache, path, new Response(value), "reference");
      }
    }
  }

  async function keepRecentViews(cache, recent, digest) {
    const chosen = [], counts = new Map();
    for (const entry of (await recent.keys()).reverse()) {
      const path = cachedRequestPath(entry);
      const view = keptView(path);
      if (view?.digest !== digest) continue;
      const count = counts.get(view.kind) ?? 0;
      if (count >= viewLimits[view.kind]) continue;
      counts.set(view.kind, count + 1);
      chosen.push({entry, path, kind: view.kind});
    }
    for (const {entry, path, kind} of chosen.reverse()) {
      const data = await recent.match(entry);
      if (data) await retainView(cache, path, data, kind);
    }
  }

  return {
    load(path) {
      return includesAnnotations(path) ? navigator.locks.request(annotationWrites, () => load(path)) : load(path);
    },
    async readOnline(path, read) {
      if (itemView.test(path)) {
        const previousRevision = (await load(path).catch(() => undefined))?.revision;
        const value = await read();
        return navigator.locks.request(referenceWrite(path), async () => {
          const current = await load(path);
          // Another window can save a newer snapshot while this response is in flight.
          if (current?.revision > value?.revision && current.revision !== previousRevision) return current;
          await save(path, value);
          return value;
        }).catch(() => value);
      }
      if (!includesAnnotations(path)) {
        const value = await read();
        await save(path, value).catch(() => {});
        return value;
      }
      // A response started before a deletion can arrive after the live change.
      const deleted = new Map();
      annotationReads.add(deleted);
      try {
        const value = await read();
        await navigator.locks.request(annotationWrites, () => save(path, withoutDeletedAnnotations(value, deleted))).catch(() => {});
        return withoutDeletedAnnotations(value, deleted);
      } finally { annotationReads.delete(deleted); }
    },
    async resumeCursor(readHead) {
      const {previous, legacy} = await navigator.locks.request(annotationWrites, async () => {
        const previous = await savedCursor();
        return {previous, legacy: !invalidated && previous === undefined && await hasAnnotationViews()};
      });
      if (previous !== undefined) return previous;
      // Existing offline views can predate the first recorded cursor.
      const head = legacy || invalidated ? "0" : await readHead().catch(() => "0");
      const initial = validCursor(head) ? head : "0";
      return navigator.locks.request(annotationWrites, async () => {
        const current = await savedCursor();
        if (current !== undefined) return current;
        if (!invalidated) await (await caches.open(events)).put(cursorKey, new Response(initial));
        return initial;
      });
    },
    async restartReplay(after) {
      await navigator.locks.request(annotationWrites, async () => {
        const current = await savedCursor();
        if (!invalidated && current === after) await (await caches.open(events)).put(cursorKey, new Response("0"));
      });
    },
    async applyChanges(changes, after, cursor) {
      if (invalidated || !validCursor(after) || !validCursor(cursor)) return;
      const byDigest = new Map();
      const deleted = new Map();
      for (const change of changes) {
        if (change.kind !== "annotation" || !change.deleted) continue;
        if (!byDigest.has(change.attachment)) byDigest.set(change.attachment, new Map());
        byDigest.get(change.attachment).set(change.id, change.revision);
        deleted.set(change.id, change.revision);
        for (const read of annotationReads) read.set(change.id, change.revision);
      }
      await navigator.locks.request(annotationWrites, async () => {
        if (byDigest.size) {
          try { await navigator.locks.request(metadata, () => removeDeletedFromViews(metadata, byDigest)); }
          finally {
            try {
              await navigator.locks.request(files, async () => {
                for (const digest of byDigest.keys()) await removeDeletedFromViews(viewName(digest), byDigest);
              });
            } finally { await navigator.locks.request(research, () => removeDeletedFromResearch(deleted)); }
          }
        }
        const current = await savedCursor();
        // Keep the previous cursor when an earlier batch failed to update the cache.
        if (!invalidated && current !== undefined && BigInt(after) <= BigInt(current) && BigInt(current) < BigInt(cursor)) {
          await (await caches.open(events)).put(cursorKey, new Response(cursor));
        }
      });
    },
    save,
    async forgetRead(path) {
      if (itemView.test(path)) await navigator.locks.request(referenceWrite(path), () => save(path, null));
      else if (keptView(path)) await save(path, null);
      else if (cacheName(path) !== metadata) {
        const name = cacheName(path);
        await navigator.locks.request(name, async () => {
          if (await caches.has(name)) await (await caches.open(name)).delete(key(path));
        });
      }
    },
    async rememberFileRecords(digest, records) {
      await navigator.locks.request(files, async () => {
        if (invalidated || !(await (await caches.open(files)).keys(fileKey(digest))).length) return;
        await keepRecords(await caches.open(viewName(digest)), await caches.open(metadata), records);
      });
    },
    async file(digest) {
      if (invalidated) return undefined;
      return (await caches.open(files)).match(fileKey(digest));
    },
    async saveFile(digest, response, {records = [], link} = {}) {
      const size = Number(response.headers.get("content-length"));
      if (!(size > 0) || size > fileLimit) {
        await response.body?.cancel();
        throw new Error("PDFs up to 32 MiB can be kept offline.");
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== size) throw new Error("The offline PDF is incomplete.");
      const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (Array.from(actual, value => value.toString(16).padStart(2, "0")).join("") !== digest) {
        throw new Error("The shared PDF did not match its saved digest.");
      }
      await navigator.locks.request(files, async () => {
        if (invalidated) return;
        const saved = await caches.open(files);
        const digests = await keptDigests();
        const alreadySaved = digests.includes(digest);
        if (!alreadySaved && digests.length >= 8) throw new Error("Remove an offline PDF before saving another.");
        const keptNames = new Set(digests.map(viewName));
        const orphaned = (await caches.keys()).filter(name => name.startsWith(views) && !keptNames.has(name));
        await Promise.all(orphaned.map(name => caches.delete(name)));
        const name = viewName(digest);
        const cache = await caches.open(name);
        try {
          const recent = await caches.open(metadata);
          await keepRecords(cache, recent, records);
          await keepRecentViews(cache, recent, digest);
          if (link) {
            const current = await recent.match(key(link.path));
            if (current) await retainView(cache, link.path, current, "link");
            else if (!(await cache.keys(key(link.path))).length) {
              const value = encode(link.data);
              if (value !== undefined) await retainView(cache, link.path, new Response(value), "link");
            }
          }
          await saved.put(fileKey(digest), new Response(bytes, {headers: {"content-type": "application/pdf"}}));
        } catch (error) {
          if (!alreadySaved) await caches.delete(name);
          throw error;
        }
      });
    },
    async removeFile(digest) {
      await navigator.locks.request(files, async () => {
        if (invalidated) return;
        await (await caches.open(files)).delete(fileKey(digest));
        await caches.delete(viewName(digest));
      });
    },
    async invalidate() {
      invalidated = true;
      await navigator.locks.request(annotationWrites, () => Promise.all([
        caches.delete(events),
        navigator.locks.request(metadata, () => caches.delete(metadata)),
        navigator.locks.request(history, () => caches.delete(history)),
        navigator.locks.request(research, () => caches.delete(research)),
        navigator.locks.request(files, async () => {
          const names = (await caches.keys()).filter(name => name === files || name.startsWith(views));
          await Promise.all(names.map(name => caches.delete(name)));
        })
      ]));
    }
  };
}
