import {cslCreatorFields, cslName, cslDate, isCslType} from "../citations/bibliography.mjs";
import {readDate, validDateParts} from "../citations/dates.mjs";
import {normalizedDoi, normalizedUrl} from "./identifiers.mjs";
import {isbns} from "./isbns.mjs";

const names = new Set(cslCreatorFields);
const dates = new Set(["issued", "original-date"]);
const acronyms = new Set(["DOI", "ISBN", "ISSN", "URL"]);
const specialistTextFields = ["authority", "jurisdiction", "event-place", "medium"];
const texts = new Set(["title", "container-title", "collection-title", "publisher", "publisher-place",
  "edition", "volume", "issue", "page", "chapter-number", "event-title", "language", "number", "version", "genre", "ISSN",
  ...specialistTextFields]);
export const metadataProposalFields = Object.freeze(["type", ...texts, ...dates, ...names, "DOI", "ISBN", "URL"]);

function text(value) {
  const candidate = typeof value === "string" ? value.trim() : Number.isFinite(value) ? String(value) : "";
  return candidate && candidate.length <= 4000 && !/\p{Cc}/u.test(candidate) ? candidate : undefined;
}

export function proposalField(field) {
  const upper = typeof field === "string" ? field.toUpperCase() : "";
  return acronyms.has(upper) ? upper : field;
}

export function proposalValue(field, value) {
  if (names.has(field)) {
    if (!Array.isArray(value) || !value.length || value.length > 100) return;
    const people = value.map(cslName);
    if (people.every(person => person && Object.values(person).every(part => typeof part !== "string" || text(part)))) return people;
  } else if (dates.has(field)) {
    const string = text(value);
    const date = typeof value === "string" ? string && readDate(string) : cslDate(value);
    if (date && (!date.literal || text(date.literal)) && (!date["date-parts"] || date["date-parts"].every(validDateParts))) return date;
  } else if (field === "type") {
    if (isCslType(value)) return value;
  } else if (field === "DOI") {
    return normalizedDoi(value) ?? undefined;
  } else if (field === "URL") {
    const url = text(value);
    if (normalizedUrl(url)) return url;
  } else if (field === "ISBN") {
    const identifiers = isbns(text(value));
    if (identifiers.length) return identifiers.join(", ");
  } else if (texts.has(field)) return text(value);
}

export function metadataProposals(input, result) {
  if (input.mode !== "parse" || !Array.isArray(result?.findings)) return [];
  const sources = new Set(input.sources.map(({itemId, sha256}) => itemId + "/" + sha256));
  return result.findings.flatMap((finding, index) => {
    const first = Array.isArray(finding?.evidence) && finding.evidence[0];
    if (!first || !finding.evidence.every(ref => ref?.itemId === first.itemId && sources.has(ref.itemId + "/" + ref.sha256))) return [];
    const field = proposalField(finding.field);
    const hasValue = Object.hasOwn(finding, "value");
    // Older jobs may contain prose alone for fields that previously had no proposal support.
    if (!hasValue && specialistTextFields.includes(field)) return [];
    const value = proposalValue(field, hasValue ? finding.value : finding.claim);
    return value === undefined ? [] : [{index, itemId: first.itemId, field, value}];
  });
}
