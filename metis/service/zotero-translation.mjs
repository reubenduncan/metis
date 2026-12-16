import {isIP} from "node:net";
import {validDateParts} from "../citations/dates.mjs";
import mapping from "../citations/zotero-mapping.json" with {type: "json"};
import {captureMetadata} from "./capture.mjs";
import {ApiError} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";

const {types, baseFields, textFields, dateFields, creatorRoles, primaryAuthors, eventPlaceTypes} = mapping;

function webUrl(value, keepQuery = false) {
  if (typeof value !== "string" || value.length > 4000) return;
  let url;
  try { url = new URL(value); } catch { return; }
  const host = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.port || url.username || url.password || isIP(host) ||
      !host.includes(".") || /\.(?:localhost|local|internal|home\.arpa|test|example|invalid)$/i.test(host)) return;
  url.hostname = host;
  if (!keepQuery) {
    const [id, duplicate] = url.searchParams.getAll("id");
    url.search = "";
    if (host === "journals.plos.org" && /^\/[a-z]+\/article$/.test(url.pathname) && duplicate === undefined &&
        /^10\.1371\/journal\.[a-z]+\.\d{7}$/i.test(id ?? "")) url.searchParams.set("id", id.toLowerCase());
  }
  url.hash = "";
  return url;
}

function sourceText(value) {
  return typeof value === "string" ? value.trim() : Number.isFinite(value) ? String(value) : "";
}

function citationDate(value) {
  const stored = /^(\d{4}-\d{2}-\d{2}) (.+)$/s.exec(value);
  const timestamp = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  const parsed = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/.exec(stored?.[1] ?? timestamp?.[1] ?? value);
  if (parsed) {
    const [year, month = 0, day = 0] = parsed.slice(1).map(part => Number(part ?? 0));
    const parts = [year, ...(month || day ? [month] : []), ...(day ? [day] : [])];
    if (year && validDateParts(parts) && (!stored || month || stored[2].trim() === String(year))) return {"date-parts": [parts]};
  }
  return {literal: stored?.[2] ?? value};
}

function citationFields(item) {
  const kind = item.itemType, aliases = baseFields[kind] ?? {};
  const field = key => sourceText(item[key]) || (aliases[key] ? sourceText(item[aliases[key]]) : "");
  const data = {type: types[kind]};
  for (const [key, candidates] of Object.entries(textFields)) {
    const value = candidates.map(field).find(Boolean);
    if (value) data[key] = value;
  }
  data["container-title"] ??= item.bookTitle ?? item.proceedingsTitle ?? item.websiteTitle;
  data.publisher ??= item.repository ?? item.institution ?? item.university;
  data.number ??= item.reportNumber ?? item.archiveID;
  data.genre ??= item.genre ?? (kind === "preprint" ? "Preprint" : undefined);
  if (eventPlaceTypes.includes(kind) && data["publisher-place"]) {
    data["event-place"] ??= data["publisher-place"];
    delete data["publisher-place"];
  }
  for (const [key, candidate] of Object.entries(dateFields)) {
    const value = field(candidate);
    if (value) data[key] = citationDate(value);
  }
  for (const creator of Array.isArray(item.creators) ? item.creators.slice(0, 200) : []) {
    const key = creator?.creatorType;
    const role = Object.hasOwn(creatorRoles, key) ? creatorRoles[key] : key && key === primaryAuthors[kind] ? "author" : undefined;
    if (!role) continue;
    const name = typeof creator.name === "string" ? creator.name.trim() : "";
    const person = name || creator.fieldMode === 1 ? {literal: name || creator.lastName || creator.firstName}
      : {family: creator.lastName, given: creator.firstName};
    (data[role] ??= []).push(person);
  }
  return data;
}

function translateItem(item, source, childAttachments) {
  if (!item || !Object.hasOwn(types, item.itemType)) return null;
  const metadata = citationFields(item);
  if (!metadata.title) return null;
  const arxiv = source.hostname === "arxiv.org" &&
    source.pathname.match(/^\/abs\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v[1-9]\d*)?\/?$/);
  const [, number, version] = arxiv || [];
  const preferred = webUrl(item.url);
  const reference = captureMetadata({
    ...metadata, URL: preferred?.origin === source.origin ? preferred.href : source.href, DOI: normalizedDoi(metadata.DOI),
    ...(number && {type: "article", URL: source.origin + "/abs/" + number, DOI: "10.48550/arxiv." + number.toLowerCase(),
      "container-title": undefined, publisher: "arXiv", number, genre: "Preprint"})
  });
  const attachments = Array.isArray(item.attachments) ? [...item.attachments, ...childAttachments] : childAttachments;
  const pdf = version ? source.origin + "/pdf/" + number + version :
    attachments.filter(file => (file?.contentType ?? file?.mimeType) === "application/pdf")
      .map(file => webUrl(file.url, true)).find(url => url?.origin === source.origin)?.href;
  return {reference, ...(pdf && {pdf})};
}

export function zoteroTranslator({endpoint = process.env.METIS_ZOTERO_TRANSLATOR_URL, fetcher = fetch} = {}) {
  if (!endpoint) return null;
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw new Error("METIS_ZOTERO_TRANSLATOR_URL must be an HTTP(S) origin");
  const upstream = new URL("/web", url);
  let pending = 0;
  return async value => {
    const source = webUrl(value);
    if (!source) throw new ApiError(400, "Use a public HTTPS page URL for Zotero translation");
    if (pending >= 8) throw new ApiError(503, "Zotero translation is busy");
    pending++;
    try {
      const response = await fetcher(upstream, {method: "POST", headers: {"content-type": "text/plain; charset=utf-8"},
        body: source.href, redirect: "error", signal: AbortSignal.timeout(6000)});
      if ([300, 400, 404, 501].includes(response.status)) {
        await response.body?.cancel();
        return {result: null};
      }
      if (!response.ok || Number(response.headers.get("content-length")) > 1_000_000) {
        await response.body?.cancel();
        throw new Error("Unexpected Zotero response");
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1_000_000) throw new Error("Zotero response exceeds limit");
        chunks.push(chunk);
      }
      const records = JSON.parse(Buffer.concat(chunks));
      if (!Array.isArray(records)) throw new Error("Expected Zotero items");
      const parents = records.filter(item => item?.itemType && !item.parentItem &&
        !["note", "attachment", "annotation"].includes(item.itemType));
      if (parents.length !== 1) return {result: null};
      const [parent] = parents;
      const childAttachments = parent.key ? records.filter(item => item?.itemType === "attachment" && item.parentItem === parent.key) : [];
      return {result: translateItem(parent, source, childAttachments)};
    } catch {
      throw new ApiError(502, "Zotero translation is temporarily unavailable");
    } finally { pending--; }
  };
}
