// CSL JSON fields that can travel with a reference. Library data and
// free-form notes have their own backup and collaboration formats.
export const cslItemTypes = Object.freeze([
  "article", "article-journal", "article-magazine", "article-newspaper", "bill", "book", "broadcast", "chapter",
  "classic", "collection", "dataset", "document", "entry", "entry-dictionary", "entry-encyclopedia", "event", "figure",
  "graphic", "hearing", "interview", "legal_case", "legislation", "manuscript", "map", "motion_picture", "musical_score",
  "pamphlet", "paper-conference", "patent", "performance", "periodical", "personal_communication", "post", "post-weblog",
  "regulation", "report", "review", "review-book", "software", "song", "speech", "standard", "thesis", "treaty", "webpage"
]);
const types = new Set(cslItemTypes);
const texts = [
  "abstract", "archive", "archive_collection", "archive_location", "archive-place", "authority", "call-number",
  "chapter-number", "citation-key", "collection-number", "collection-title", "container-title", "container-title-short",
  "dimensions", "division", "DOI", "edition", "event", "event-title", "event-place", "genre", "ISBN", "ISSN", "issue",
  "jurisdiction", "keyword", "language", "medium", "number", "number-of-pages", "number-of-volumes", "original-publisher",
  "original-publisher-place", "original-title", "page", "page-first", "part", "part-title", "PMCID", "PMID", "printing",
  "publisher", "publisher-place", "references", "reviewed-genre", "reviewed-title", "scale", "section", "source",
  "status", "supplement", "title-short", "version", "volume", "volume-title", "volume-title-short"
];
export const cslCreatorFields = Object.freeze([
  "author", "chair", "collection-editor", "compiler", "composer", "container-author", "contributor", "curator",
  "director", "editor", "editorial-director", "executive-producer", "guest", "host", "illustrator", "interviewer",
  "narrator", "organizer", "original-author", "performer", "producer", "recipient", "reviewed-author", "script-writer",
  "series-creator", "translator"
]);
const dates = ["accessed", "available-date", "event-date", "issued", "original-date", "submitted"];
const nameFields = ["literal", "family", "given", "suffix", "dropping-particle", "non-dropping-particle"];
const nameOptions = ["comma-suffix", "static-ordering", "parse-names"];

export const bibliographyBatchSize = 100;
export const bibliographyBatchBytes = 2_200_000;
export const bibliographyTextBytes = 16 * 1024 * 1024;
const utf8 = new TextEncoder();

function string(value) {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : undefined;
}

function scalar(value) {
  return typeof value === "boolean" || Number.isFinite(value) ? value : string(value);
}

export function cslName(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const name = {};
  for (const field of nameFields) {
    const text = string(value[field]);
    if (text !== undefined) name[field] = text;
  }
  if (!name.literal && !name.family && !name.given) return;
  for (const field of nameOptions) {
    const option = scalar(value[field]);
    if (option !== undefined) name[field] = option;
  }
  return name;
}

export function cslDate(value) {
  if (string(value)) return {literal: value};
  if (Number.isSafeInteger(value)) return {"date-parts": [[value]]};
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const result = {};
  const parts = value["date-parts"];
  if (Array.isArray(parts) && parts.length > 0 && parts.length <= 2 &&
      parts.every(part => Array.isArray(part) && part.length > 0 && part.length <= 3 &&
        part.every(n => Number.isSafeInteger(n) || (typeof n === "string" && /^-?\d+$/.test(n) && Number.isSafeInteger(Number(n)))))) {
    result["date-parts"] = parts.map(part => part.map(Number));
  }
  const literal = string(value.literal) ?? (result["date-parts"] ? undefined : string(value.raw));
  if (literal !== undefined) result.literal = literal;
  if (!result.literal && !result["date-parts"]) return;
  const season = typeof value.season === "boolean" ? undefined : scalar(value.season);
  const circa = scalar(value.circa);
  if (season !== undefined) result.season = season;
  if (circa !== undefined) result.circa = circa;
  return result;
}

function webUrl(value) {
  if (!string(value)) return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return value;
  } catch { /* Invalid or local link. */ }
}

export const isCslType = value => types.has(value);

export function bibliographyRecord(source, {forExport = false} = {}) {
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new TypeError("Expected a reference object");
  const title = string(source.title) ?? (forExport ? "[Untitled]" : undefined);
  if (!title) throw new TypeError("Expected a nonempty title");
  if (!forExport && utf8.encode(title).length > 65_535) throw new TypeError("Title exceeds size limit");
  if (!forExport && !isCslType(source.type)) throw new TypeError("Expected a CSL item type");
  const data = {type: isCslType(source.type) ? source.type : "document", title};
  const id = string(source.id) ?? (Number.isSafeInteger(source.id) ? source.id : undefined);
  if (id !== undefined) data.id = id;
  for (const field of texts) {
    const value = source[field] ?? (field === "container-title-short" ? source.journalAbbreviation
      : field === "title-short" ? source.shortTitle : undefined);
    const text = Number.isFinite(value) ? String(value) : string(value);
    if (text !== undefined) data[field] = text;
  }
  const url = webUrl(source.URL);
  if (url !== undefined) data.URL = url;
  for (const field of cslCreatorFields) {
    if (!Array.isArray(source[field])) continue;
    const names = source[field].map(cslName).filter(Boolean);
    if (names.length) data[field] = names;
  }
  for (const field of dates) {
    const value = cslDate(source[field]);
    if (value) data[field] = value;
  }
  return data;
}
