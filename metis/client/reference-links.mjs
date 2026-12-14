const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const keys = new Set(["library", "reference", "attachment", "page"]);

export function readReferenceLink(value) {
  if (typeof value !== "string") return null;
  value = value.trim();
  if (!value || value.length > 2048) return null;
  if (!value.startsWith("#")) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.username || url.password) return null;
    value = url.hash;
  }
  const fields = new URLSearchParams(value.slice(1));
  if ([...fields.keys()].some(key => !keys.has(key) || fields.getAll(key).length !== 1)) return null;
  const library = fields.get("library");
  const reference = fields.get("reference");
  const attachment = fields.get("attachment");
  const page = fields.get("page");
  if (!uuid.test(library ?? "") || !uuid.test(reference ?? "")) return null;
  if (attachment === null && page === null) return {library, reference};
  if (!digest.test(attachment ?? "") || !/^[1-9]\d{0,6}$/.test(page ?? "") || Number(page) > 1_000_000) return null;
  return {library, reference, attachment, page: Number(page)};
}

export function referenceLinkUrl(origin, link) {
  const url = new URL("/", origin);
  url.hash = new URLSearchParams(link).toString();
  return url.href;
}
