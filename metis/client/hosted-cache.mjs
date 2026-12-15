const metadataLimit = 512 * 1024;
const fileLimit = 32 * 1024 * 1024;
const uuid = "[a-f0-9-]{36}";
const cachedPath = new RegExp(`^/(?:session|research/capabilities|collections|items(?:/${uuid}(?:/collections|/annotations)?)?)(?:\\?.*)?$`);

export function cacheableLibraryRead(path, method) {
  return (!method || method === "GET") && cachedPath.test(path);
}

export function libraryReadUnavailable(error) {
  return error instanceof TypeError || [502, 503, 504].includes(error.status);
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
  const key = path => new URL("/_offline" + path, location.origin).href;
  const fileKey = digest => key("/pdf/" + digest);
  let invalidated = false;

  async function retain(name, path, response, limit, evict = true) {
    if (invalidated) return;
    await navigator.locks.request(name, async () => {
      if (invalidated) return;
      const cache = await caches.open(name);
      await cache.delete(path);
      const keys = await cache.keys();
      if (!evict && keys.length >= limit) throw new Error("Remove an offline PDF before saving another.");
      for (const entry of keys.slice(0, Math.max(0, keys.length + 1 - limit))) await cache.delete(entry);
      await cache.put(path, response);
    });
  }

  return {
    async load(path) {
      if (invalidated) return undefined;
      const cache = await caches.open(metadata);
      async function read(path) {
        if (invalidated) return;
        const response = await cache.match(key(path));
        const value = await response?.json();
        if (!invalidated) return value;
      }
      return (await read(path)) ?? await savedAnnotationFocus(path, read);
    },
    async save(path, data) {
      const encoded = JSON.stringify(data);
      if (new Blob([encoded]).size <= metadataLimit) await retain(metadata, key(path), new Response(encoded), 256);
    },
    async file(digest) {
      if (invalidated) return undefined;
      return (await caches.open(files)).match(fileKey(digest));
    },
    async saveFile(digest, response) {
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
      await retain(files, fileKey(digest), new Response(bytes, {headers: {"content-type": "application/pdf"}}), 8, false);
    },
    async removeFile(digest) {
      await navigator.locks.request(files, async () => {
        if (!invalidated) await (await caches.open(files)).delete(fileKey(digest));
      });
    },
    async invalidate() {
      invalidated = true;
      await Promise.all([metadata, files].map(name => navigator.locks.request(name, () => caches.delete(name))));
    }
  };
}
