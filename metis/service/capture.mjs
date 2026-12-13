import {ApiError} from "./errors.mjs";
import {normalizedDoi, normalizedUrl} from "./identifiers.mjs";

const textFields = ["container-title", "publisher", "volume", "issue", "page", "ISBN", "ISSN", "language", "number", "genre", "version"];
const types = new Set(["article", "article-journal", "article-magazine", "article-newspaper", "book", "chapter", "dataset",
  "paper-conference", "post-weblog", "report", "software", "thesis", "webpage", "manuscript"]);
function clean(value, size = 4000) {
  return typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, size) : "";
}

export function captureMetadata(input) {
  const title = clean(input.title);
  if (!title || !types.has(input.type)) throw new ApiError(400, "Capture requires a title and supported CSL type");
  const data = {title, type: input.type};
  const doi = normalizedDoi(input.DOI);
  const url = normalizedUrl(input.URL);
  if ((input.DOI && !doi) || (input.URL && !url) || (!doi && !url)) {
    throw new ApiError(400, "Capture requires a valid DOI or HTTP(S) URL");
  }
  if (doi) data.DOI = doi;
  if (url) data.URL = url;
  for (const field of textFields) {
    const value = clean(input[field]);
    if (value) data[field] = value;
  }
  for (const role of ["author", "editor", "translator"]) {
    if (!Array.isArray(input[role])) continue;
    const creators = input[role].slice(0, 100).flatMap(name => {
      const literal = clean(name?.literal, 500);
      const family = clean(name?.family, 500);
      const given = clean(name?.given, 500);
      if (literal) return [{literal}];
      return family || given ? [{...(family && {family}), ...(given && {given})}] : [];
    });
    if (creators.length) data[role] = creators;
  }
  const date = input.issued?.["date-parts"]?.[0];
  if (Array.isArray(date) && date.length >= 1 && date.length <= 3 && date.every(Number.isSafeInteger) &&
      date[0] >= 1 && date[0] <= 9999 && (date.length < 2 || date[1] >= 1 && date[1] <= 12) &&
      (date.length < 3 || date[2] >= 1 && date[2] <= new Date(Date.UTC(date[0] + 400, date[1], 0)).getUTCDate())) {
    data.issued = {"date-parts": [date]};
  }
  return data;
}
