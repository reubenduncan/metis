import {captureMetadata} from "./capture.mjs";
import {ApiError} from "./errors.mjs";
import {normalizedDoi, normalizedUrl} from "./identifiers.mjs";
import {mergeDiscoveryCandidates} from "./discovery-evidence.mjs";

const crossrefEndpoint = "https://api.crossref.org/works";
const dataciteEndpoint = "https://api.datacite.org/dois";
const type = {"journal-article": "article-journal", "book-chapter": "chapter", "book-section": "chapter",
  "book-part": "chapter", "proceedings-article": "paper-conference", "posted-content": "manuscript", "monograph": "book",
  "edited-book": "book", "reference-book": "book", "dissertation": "thesis"};
const cslTypes = new Set(["book", "report", "dataset"]);
const scholarlyFilter = [...Object.keys(type), ...cslTypes].map(kind => "type:" + kind).join(",");
const dataciteTypes = new Map(Object.entries({Book: "book", BookChapter: "chapter", ConferencePaper: "paper-conference",
  DataPaper: "article-journal", Dataset: "dataset", Dissertation: "thesis", JournalArticle: "article-journal",
  Preprint: "manuscript", Report: "report", Software: "software"}));
const dataciteFields = "doi,titles,types,creators,publisher,publicationYear,version,url,language,container";

function searchInput(params) {
  const query = params.get("q")?.trim(), identifier = params.get("doi"), doi = normalizedDoi(identifier);
  if ((identifier && !doi) || (identifier && query) || (!identifier && !query) || query?.length > 300) {
    throw new ApiError(400, "Enter one valid DOI or a search query of at most 300 characters");
  }
  return {query, doi};
}

const doiUrl = doi => "https://doi.org/" + encodeURIComponent(doi).replace(/%2F/gi, "/");

async function catalogJson(url, fetcher, label, {doi, signal, defer} = {}) {
  const timeout = AbortSignal.timeout(8000);
  let response;
  try { response = await fetcher(url, {redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout}); }
  catch { throw new ApiError(502, label + " lookup is temporarily unavailable"); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (doi && response.status === 404) return null;
    const retry = response.headers.get("retry-after");
    if (defer && (response.status === 429 || (response.status === 503 && retry !== null))) {
      const seconds = /^\d+$/.test(retry ?? "") ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000);
      const retryAfter = Number.isSafeInteger(seconds) ? Math.min(86_400, Math.max(1, seconds)) : 2;
      defer(retryAfter);
      throw new ApiError(502, label + " is temporarily limiting requests", {retryAfter});
    }
    throw new ApiError(502, label + " lookup is temporarily unavailable");
  }
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 5_000_000) throw new Error("Response exceeds limit");
      chunks.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(chunks));
    if (!result || typeof result !== "object") throw new Error("Missing response object");
    return result;
  } catch { throw new ApiError(502, label + " returned unusable metadata"); }
}

function candidate(data, label, url) { return {data: captureMetadata(data), evidence: {provider: label, url}}; }

export function crossrefCatalog({enabled = process.env.METIS_CROSSREF_ENABLED === "1",
  email = process.env.METIS_CROSSREF_EMAIL, fetcher = fetch, requestSlot} = {}) {
  if (!enabled) return null;
  return async (params, {signal, scholarlyOnly = false, beforeRequest} = {}) => {
    const {query, doi} = searchInput(params);
    const url = new URL(crossrefEndpoint + (doi ? "/" + encodeURIComponent(doi) : ""));
    if (!doi) {
      url.searchParams.set("query.bibliographic", query);
      url.searchParams.set("rows", "12");
      if (scholarlyOnly) url.searchParams.set("filter", scholarlyFilter);
    }
    if (email) url.searchParams.set("mailto", email);
    const request = requestSlot
      ? () => requestSlot({doi: Boolean(doi), polite: Boolean(email), signal, beforeRequest},
        (admitted, defer) => catalogJson(url, fetcher, "Crossref", {doi, signal: admitted, defer}))
      : () => catalogJson(url, fetcher, "Crossref", {doi, signal});
    let response;
    try { response = await request(); }
    catch (error) {
      if (error.status !== 502 || !(error.details?.retryAfter <= 2)) throw error;
      response = await request();
    }
    if (!response) return {source: "crossref", results: []};
    const works = doi && response.message ? [response.message] : response.message?.items;
    if (!Array.isArray(works)) throw new ApiError(502, "Crossref returned unusable metadata");
    const results = works.flatMap(work => {
      const workDoi = normalizedDoi(work?.DOI);
      if (!workDoi || (doi && doi !== workDoi) || typeof work.title?.[0] !== "string" || !work.title[0].trim()) return [];
      const kind = Object.hasOwn(type, work.type) ? type[work.type] : cslTypes.has(work.type) ? work.type : null;
      if (scholarlyOnly && !kind) return [];
      return [candidate({DOI: workDoi, URL: doiUrl(workDoi), title: work.title[0], type: kind ?? "webpage",
        author: work.author, issued: work.issued, "container-title": work["container-title"]?.[0],
        publisher: work.publisher, volume: work.volume, issue: work.issue, page: work.page,
        ISBN: work.ISBN?.[0], ISSN: work.ISSN?.[0], language: work.language
      }, "Crossref", crossrefEndpoint + "/" + encodeURIComponent(workDoi))];
    });
    return {source: "crossref", results};
  };
}

function dataciteCandidate(record, doi, scholarlyOnly) {
  const work = record?.attributes;
  const workDoi = normalizedDoi(work?.doi);
  if (!workDoi || workDoi !== normalizedDoi(record.id) || (doi && doi !== workDoi)) return [];
  const titles = Array.isArray(work.titles) ? work.titles.filter(entry => typeof entry?.title === "string" && entry.title.trim()) : [];
  const title = titles.find(entry => !entry.titleType)?.title ?? titles[0]?.title;
  const kind = dataciteTypes.get(work.types?.resourceTypeGeneral);
  if (!title || (scholarlyOnly && !kind)) return [];
  const author = Array.isArray(work.creators) ? work.creators.slice(0, 100).map(name => {
    const given = name?.givenName, family = name?.familyName;
    const organizational = typeof name?.nameType === "string" && name.nameType.toLowerCase() === "organizational";
    return organizational || (!given && !family)
      ? {literal: name?.name} : {given, family};
  }) : [];
  return [candidate({DOI: workDoi, URL: normalizedUrl(work.url) ?? doiUrl(workDoi), title, type: kind ?? "webpage", author,
    issued: {"date-parts": [[work.publicationYear]]}, version: work.version, language: work.language,
    publisher: typeof work.publisher === "string" ? work.publisher : work.publisher?.name,
    "container-title": work.container?.title, volume: work.container?.volume, issue: work.container?.issue
  }, "DataCite", dataciteEndpoint + "/" + encodeURIComponent(workDoi))];
}

export function dataciteCatalog({enabled = process.env.METIS_DATACITE_ENABLED === "1",
  email = process.env.METIS_DATACITE_EMAIL, fetcher = fetch} = {}) {
  if (!enabled) return null;
  return async (params, {signal, scholarlyOnly = false} = {}) => {
    const {query, doi} = searchInput(params);
    const url = new URL(dataciteEndpoint + (doi ? "/" + encodeURIComponent(doi) : ""));
    if (!doi) {
      // The library accepts bibliographic text. Quote words so the provider treats them as terms.
      const words = query.match(/[\p{L}\p{N}\p{M}]+/gu);
      if (!words) return {source: "datacite", results: []};
      url.searchParams.set("query", words.map(word => '"' + word + '"').join(" "));
      url.searchParams.set("page[size]", "12");
      url.searchParams.set("fields[dois]", dataciteFields);
      if (scholarlyOnly) url.searchParams.set("resource-type-id", [...dataciteTypes.keys()].join(","));
    }
    if (email) url.searchParams.set("mailto", email);
    const response = await catalogJson(url, fetcher, "DataCite", {doi, signal});
    if (!response) return {source: "datacite", results: []};
    const works = doi && response.data ? [response.data] : response.data;
    if (!Array.isArray(works)) throw new ApiError(502, "DataCite returned unusable metadata");
    return {source: "datacite", results: works.flatMap(record => dataciteCandidate(record, doi, scholarlyOnly))};
  };
}

export function discoveryCatalog({crossrefSlot, crossref = crossrefCatalog({requestSlot: crossrefSlot}), datacite = dataciteCatalog()} = {}) {
  if (!crossref || !datacite) return crossref ?? datacite;
  return async (params, options = {}) => {
    const {doi} = searchInput(params);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const pending = [crossref, datacite].map(catalog => Promise.resolve().then(() => catalog(params, {...options, signal})));
    try {
      if (doi) {
        const match = await Promise.any(pending.map(async search => {
          const {results} = await search;
          const matching = results.find(result => normalizedDoi(result.data.DOI) === doi);
          if (!matching) throw new Error("No DOI match");
          return matching;
        })).catch(() => null);
        signal.throwIfAborted();
        if (match) return {source: "combined", results: [match]};
      }
      const settled = await Promise.allSettled(pending);
      signal.throwIfAborted();
      const unavailable = ["crossref", "datacite"].filter((_, index) => settled[index].status === "rejected");
      if (unavailable.length === settled.length) throw new ApiError(502, "Source discovery is temporarily unavailable");
      const lists = doi ? [] : settled.map(result => result.value?.results ?? []);
      const results = new Map();
      for (let rank = 0; rank < 12; rank++) {
        for (const list of lists) {
          const entry = list[rank];
          if (!entry) continue;
          const key = entry.data.DOI;
          if (results.has(key)) results.set(key, mergeDiscoveryCandidates(results.get(key), entry));
          else if (results.size < 12) results.set(key, entry);
        }
      }
      return {source: "combined", results: [...results.values()], ...(unavailable.length && {unavailable})};
    } finally { controller.abort(); }
  };
}
