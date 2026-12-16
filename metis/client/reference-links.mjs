import {referenceIdentifiers} from "../citations/reference-identifiers.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const identifierKeys = ["doi", "isbn", "urlDigest", "type"];
const keys = new Set(["library", "reference", "attachment", "page", "annotation", ...identifierKeys]);
const maxLinkLength = 8192;

function readFields(fields, desktop = false) {
  if ([...fields.keys()].some(key => (!keys.has(key) && !(desktop && key === "origin")) || fields.getAll(key).length !== 1)) return null;
  const library = fields.get("library");
  const reference = fields.get("reference");
  const attachment = fields.get("attachment");
  const page = fields.get("page");
  const annotation = fields.get("annotation");
  if (!uuid.test(library ?? "") || !uuid.test(reference ?? "")) return null;
  const identifiers = referenceIdentifiers(Object.fromEntries(identifierKeys.map(key => [key, fields.get(key)])));
  if (!identifiers) return null;
  if (attachment === null && page === null && annotation === null) return {library, reference, ...identifiers};
  if (!digest.test(attachment ?? "") || !/^[1-9]\d{0,6}$/.test(page ?? "") || Number(page) > 1_000_000) return null;
  if (annotation !== null && !uuid.test(annotation)) return null;
  return {library, reference, attachment, page: Number(page), ...(annotation && {annotation}), ...identifiers};
}

function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}

export function readDesktopReferenceLink(value) {
  if (typeof value !== "string" || !value || value.length > maxLinkLength) return null;
  const url = parseUrl(value);
  if (!url || url.protocol !== "metis:" || url.host !== "open" || !["", "/"].includes(url.pathname) ||
      url.username || url.password || url.hash) return null;
  const link = readFields(url.searchParams, true);
  if (!link) return null;
  const origin = url.searchParams.get("origin");
  if (origin === null) return link;
  const server = parseUrl(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(server?.hostname);
  if (!server || !(server.protocol === "https:" || (loopback && server.protocol === "http:")) || server.origin !== origin) return null;
  return {...link, origin};
}

export function readReferenceLink(value) {
  if (typeof value !== "string") return null;
  value = value.trim();
  if (!value || value.length > maxLinkLength) return null;
  if (value.startsWith("#")) return readFields(new URLSearchParams(value.slice(1)));
  const url = parseUrl(value);
  if (url?.protocol === "metis:") return readDesktopReferenceLink(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.username || url.password) return null;
  return readFields(new URLSearchParams(url.hash.slice(1)));
}

export function referenceLinkUrl(origin, link) {
  const url = new URL("/", origin);
  url.hash = new URLSearchParams(link).toString();
  return url.href;
}

export function desktopReferenceLinkUrl(link) {
  return "metis://open?" + new URLSearchParams(link).toString();
}
