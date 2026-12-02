import {captureMetadata} from "./capture.mjs";
import {ApiError} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";

const provider = "https://api.crossref.org/works";
const type = {"journal-article": "article-journal", "book-chapter": "chapter", "book-section": "chapter",
  "book-part": "chapter", "proceedings-article": "paper-conference", "posted-content": "manuscript", "monograph": "book",
  "edited-book": "book", "reference-book": "book", "dissertation": "thesis"};
const cslTypes = new Set(["book", "report", "dataset"]);
const scholarlyFilter = [...Object.keys(type), ...cslTypes].map(kind => "type:" + kind).join(",");

export function crossrefCatalog({enabled = process.env.METIS_CROSSREF_ENABLED === "1",
  email = process.env.METIS_CROSSREF_EMAIL, fetcher = fetch} = {}) {
  if (!enabled) return null;
  return async (params, {signal, scholarlyOnly = false} = {}) => {
    const query = params.get("q")?.trim(), identifier = params.get("doi");
    const doi = normalizedDoi(identifier);
    if ((identifier && !doi) || (identifier && query) || (!identifier && !query) || query?.length > 300) {
      throw new ApiError(400, "Enter one valid DOI or a search query of at most 300 characters");
    }
    const url = new URL(provider + (doi ? "/" + encodeURIComponent(doi) : ""));
    if (!doi) {
      url.searchParams.set("query.bibliographic", query);
      url.searchParams.set("rows", "12");
      if (scholarlyOnly) url.searchParams.set("filter", scholarlyFilter);
    }
    if (email) url.searchParams.set("mailto", email);
    let response;
    const timeout = AbortSignal.timeout(8000);
    try { response = await fetcher(url, {redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout}); }
    catch { throw new ApiError(502, "Crossref lookup is temporarily unavailable"); }
    if (doi && response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return {source: "crossref", results: []};
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(502, "Crossref lookup is temporarily unavailable");
    }
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 5_000_000) throw new Error("Response exceeds limit");
        chunks.push(chunk);
      }
      const {message} = JSON.parse(Buffer.concat(chunks));
      const works = doi ? [message] : message.items;
      if (!Array.isArray(works)) throw new Error("Missing records");
      const results = works.flatMap(work => {
        const workDoi = normalizedDoi(work?.DOI);
        if (!workDoi || (doi && doi !== workDoi) || typeof work.title?.[0] !== "string" || !work.title[0].trim()) return [];
        const kind = Object.hasOwn(type, work.type) ? type[work.type] : cslTypes.has(work.type) ? work.type : null;
        if (scholarlyOnly && !kind) return [];
        const data = captureMetadata({
          DOI: workDoi, URL: "https://doi.org/" + encodeURIComponent(workDoi).replace(/%2F/gi, "/"),
          title: work.title[0], type: kind ?? "webpage",
          author: work.author, issued: work.issued, "container-title": work["container-title"]?.[0],
          publisher: work.publisher, volume: work.volume, issue: work.issue, page: work.page,
          ISBN: work.ISBN?.[0], ISSN: work.ISSN?.[0], language: work.language
        });
        return [{data, evidence: {provider: "Crossref", url: provider + "/" + encodeURIComponent(workDoi)}}];
      });
      return {source: "crossref", results};
    } catch { throw new ApiError(502, "Crossref returned unusable metadata"); }
  };
}
