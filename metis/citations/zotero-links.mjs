export const zoteroKey = /^[A-Z0-9]{8}$/;
export const zoteroGroup = /^[1-9]\d{0,15}$/;

export function readZoteroLink(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "zotero:" || !["select", "open-pdf"].includes(url.host) ||
      url.username || url.password || url.hash) return null;
  const path = /^\/(?:library|groups\/([1-9]\d{0,15}))\/items\/([A-Z0-9]{8})\/?$/.exec(url.pathname);
  if (!path) return null;
  const group = path[1] ?? "", key = path[2];
  if (url.host === "select") return url.search ? null : {kind: "select", group, key};
  const fields = url.searchParams;
  if ([...fields.keys()].some(name => !["page", "annotation"].includes(name) || fields.getAll(name).length !== 1)) return null;
  const page = fields.get("page") ?? "1", annotation = fields.get("annotation");
  if (!/^[1-9]\d{0,6}$/.test(page) || Number(page) > 1_000_000 || (annotation !== null && !zoteroKey.test(annotation))) return null;
  return {kind: "pdf", group, key, page: Number(page), ...(annotation && {annotation})};
}
