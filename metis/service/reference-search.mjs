import {isDeepStrictEqual} from "node:util";
import {cslCreatorFields} from "../citations/bibliography.mjs";
import {dateFields, dateText} from "../citations/dates.mjs";
import {identifiers} from "./identifiers.mjs";
import {isbns, singleIsbn} from "./isbns.mjs";

export const referenceTermBytes = 768;
export const referenceSearchTimeout = 5000;
const textFields = ["title", "container-title", "collection-title", "publisher", "publisher-place",
  "event-title", "edition", "volume", "issue", "page", "chapter-number", "number", "genre", "version",
  "language", "DOI", "ISSN", "type"];
const originalCreatorFields = ["author", "editor", "translator"];
const specialistTextFields = ["authority", "jurisdiction", "event-place", "medium"];
const searchableTextFields = [...textFields, ...specialistTextFields];
export const specialistSearchFields = Object.freeze([
  ...specialistTextFields, ...cslCreatorFields.filter(role => !originalCreatorFields.includes(role))
]);
const tracked = [...searchableTextFields, ...dateFields, ...cslCreatorFields, "ISBN", "tags"];
const segmenter = new Intl.Segmenter("und", {granularity: "word"});
const commonPrefixSample = 4096;

function words(value) {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string" || !value) return [];
  const text = value.normalize("NFKD").toLowerCase()
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
    .replace(/['’‘\p{Pd}]/gu, " ");
  return Array.from(segmenter.segment(text), entry => entry.isWordLike ? entry.segment : null).filter(Boolean);
}

// Identifier lookups use a prefix that text tokens cannot generate.
const isbnTerm = isbn => "\u0000" + isbn;

export function referenceTermRows(library, item, data, {specialist = true} = {}) {
  const values = (specialist ? searchableTextFields : textFields).map(field => data[field]);
  for (const date of dateFields) values.push(dateText(data[date]));
  for (const role of specialist ? cslCreatorFields : originalCreatorFields) {
    if (!Array.isArray(data[role])) continue;
    for (const person of data[role]) {
      for (const name of ["literal", "given", "family", "suffix", "dropping-particle", "non-dropping-particle"]) {
        values.push(person?.[name]);
      }
    }
  }
  if (Array.isArray(data.tags)) values.push(...data.tags);
  const terms = new Set(values.flatMap(words));
  for (const isbn of isbns(data.ISBN)) {
    terms.add(isbn);
    terms.add(isbnTerm(isbn));
  }
  return [...terms].map(word => Buffer.from(word)).filter(term => term.length <= referenceTermBytes)
    .map(term => ({library, item, term}));
}

export async function insertReferenceTerms(tx, rows) {
  for (let offset = 0; offset < rows.length; offset += 500) {
    await tx("metis_reference_terms").insert(rows.slice(offset, offset + 500));
  }
}

export async function indexReference(tx, library, item, data, {previous, replace = false} = {}) {
  if (previous && !replace && tracked.every(field => isDeepStrictEqual(previous[field], data[field]))) return;
  if (previous || replace) await tx("metis_reference_terms").where({library, item}).delete();
  await insertReferenceTerms(tx, referenceTermRows(library, item, data));
}

function matchTerm(query, {lower, upper}) {
  return upper ? query.where("term", ">=", lower).where("term", "<", upper) : query.where({term: lower});
}

async function rarestTerm(db, postings, terms) {
  if (terms.length === 1) return terms[0];
  const probes = terms.map((term, position) => {
    const sample = matchTerm(postings(), term).limit(64).as("sample");
    return db.from(sample).select({position: db.raw("?", [position])}).count("* as count");
  });
  const counts = await db.unionAll(probes, true).timeout(referenceSearchTimeout, {cancel: true});
  const first = counts.reduce((best, row) => Number(row.count) < Number(best.count) ? row : best);
  return Number(first.count) ? terms[Number(first.position)] : null;
}

export async function filterReferences(db, library, query, input, after) {
  const id = identifiers({DOI: input, URL: input.trim()})[0];
  if (id) {
    query.whereIn("id", db("metis_item_identifiers").where({library, ...id}).select("item"));
    return;
  }
  const isbn = singleIsbn(input);
  const parts = isbn ? [isbnTerm(isbn)] : words(input);
  const lastIsPrefix = !isbn && /[\p{L}\p{M}\p{N}]$/u.test(input);
  const exact = new Set(lastIsPrefix ? parts.slice(0, -1) : parts);
  const prefix = lastIsPrefix && !exact.has(parts.at(-1)) ? parts.at(-1) : null;
  if (!exact.size && !prefix) {
    query.whereRaw("1 = 0");
    return;
  }
  const postings = () => {
    const rows = db("metis_reference_terms").where({library}).select("item");
    if (after) rows.where("item", ">", after);
    return rows;
  };
  const terms = [...exact].map(word => ({lower: Buffer.from(word)}));
  if (prefix) {
    const lower = Buffer.from(prefix), upper = Buffer.from(lower);
    // Tokens are stored as UTF-8 bytes. The byte after the prefix's last
    // byte forms an exclusive upper bound for its entire prefix range.
    upper[upper.length - 1]++;
    terms.push({lower, upper});
  }
  const candidates = () => db("metis_reference_terms").where({library}).whereColumn("item", "metis_items.id");
  function requireTerm(term) {
    const exists = matchTerm(candidates(), term).select(db.raw("1")).limit(1);
    query.whereRaw("1 = (?)", [exists]);
  }
  if (terms.length === 1 && terms[0].upper) {
    const term = terms[0];
    const sample = matchTerm(postings(), term).limit(commonPrefixSample).as("sample");
    const {count} = await db.from(sample).count("* as count").first().timeout(referenceSearchTimeout, {cancel: true});
    if (!Number(count)) {
      query.whereRaw("1 = 0");
      return;
    }
    if (Number(count) === commonPrefixSample) {
      // PostgreSQL can use a semi-join on ordered reference keys and stop at
      // the page limit. A scalar subquery can make it probe every reference
      // before sorting, particularly right after a large import.
      if (db.client.config.client === "pg") query.whereExists(matchTerm(candidates(), term).select(db.raw("1")));
      else requireTerm(term);
      return;
    }
  }
  // Sample bounded posting lists so a common word cannot drive a query for
  // a rare match. Verify the other words with indexed probes per candidate.
  const anchor = await rarestTerm(db, postings, terms);
  if (!anchor) {
    query.whereRaw("1 = 0");
    return;
  }
  query.whereIn("id", matchTerm(postings(), anchor));
  const remaining = terms.filter(term => term !== anchor);
  const exactTerms = remaining.filter(term => !term.upper).map(term => term.lower);
  if (exactTerms.length > 6) {
    const count = candidates().whereIn("term", exactTerms).count("*");
    query.whereRaw("(?) = ?", [count, exactTerms.length]);
  }
  for (const term of remaining) {
    if (term.upper || exactTerms.length <= 6) requireTerm(term);
  }
}
