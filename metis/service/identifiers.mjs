import {createHash} from "node:crypto";
import {insertIsbns, isbnRows} from "./isbns.mjs";

export function uuidFromText(namespace, text) {
  const digest = createHash("sha256").update(namespace + "\0").update(text).digest();
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return [[0, 4], [4, 6], [6, 8], [8, 10], [10, 16]].map(([start, end]) => digest.toString("hex", start, end)).join("-");
}

export function normalizedDoi(input) {
  if (typeof input !== "string") return null;
  let value = input.trim().replace(/^doi:\s*/i, "");
  if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(value)) {
    try { value = decodeURIComponent(new URL(value).pathname.slice(1)); }
    catch { return null; }
  }
  return value.length <= 500 && /^10\.\d{4,9}\/[^\s\p{Cc}]+$/u.test(value) ? value.toLowerCase() : null;
}

export function normalizedUrl(input) {
  if (typeof input !== "string" || input.length > 4000) return null;
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch { return null; }
}

export function identifiers(data) {
  const values = {doi: normalizedDoi(data.DOI), url: normalizedUrl(data.URL)};
  return Object.entries(values).filter(([, value]) => value)
    .map(([kind, value]) => ({kind, digest: createHash("sha256").update(value).digest("hex")}));
}

export async function indexItem(tx, library, item, data, {previous, replace = false} = {}) {
  if (!previous || replace || previous.DOI !== data.DOI || previous.URL !== data.URL) {
    if (previous || replace) await tx("metis_item_identifiers").where({library, item}).delete();
    const keys = identifiers(data);
    if (keys.length) await tx("metis_item_identifiers").insert(keys.map(key => ({library, item, ...key})));
  }
  if (!previous || replace || previous.ISBN !== data.ISBN || previous.type !== data.type) {
    if (previous || replace) await tx("metis_item_isbns").where({library, item}).delete();
    await insertIsbns(tx, isbnRows(library, item, data));
  }
}
