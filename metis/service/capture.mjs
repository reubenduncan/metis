import {cslCreatorFields, cslItemTypes, isCslType} from "../citations/bibliography.mjs";
import {validDateParts} from "../citations/dates.mjs";
import {ApiError} from "./errors.mjs";
import {findHistoricalIdentifierMatch} from "./citation-links.mjs";
import {duplicateTargets} from "./duplicates.mjs";
import {identifiers, normalizedDoi, normalizedUrl, referenceTypeValue} from "./identifiers.mjs";
import {bookIsbns, isbns} from "./isbns.mjs";
import {managedPdfDigests} from "./pdf-search.mjs";

const textFields = ["container-title", "publisher", "volume", "issue", "page", "ISBN", "ISSN", "language", "number", "genre", "version",
  "authority", "call-number", "chapter-number", "collection-number", "collection-title", "container-title-short", "dimensions",
  "edition", "event-place", "event-title", "jurisdiction", "medium", "number-of-pages", "number-of-volumes", "original-publisher",
  "original-publisher-place", "part-title", "PMCID", "PMID", "publisher-place", "scale", "section", "status", "title-short"];
const captureDates = ["issued", "original-date", "submitted", "accessed"];
const generalTypes = ["webpage", "document"];
const articleTypes = ["article-journal", "article-magazine", "article-newspaper", "paper-conference"];
function clean(value, size = 4000) {
  return typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, size) : "";
}

export function captureMetadata(input) {
  const title = clean(input.title);
  if (!title || !isCslType(input.type)) throw new ApiError(400, "Capture requires a title and supported CSL type");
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
  for (const role of cslCreatorFields) {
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
  for (const field of captureDates) {
    const date = input[field]?.["date-parts"]?.[0];
    const literal = clean(input[field]?.literal, 1000);
    if (validDateParts(date) && date[0] >= 1 && date[0] <= 9999) data[field] = {"date-parts": [date]};
    else if (literal) data[field] = {literal};
  }
  return data;
}

async function uniqueCaptureMatch(tx, library, query, {compatibleArchived, compatibleRetained} = {}) {
  const [first, second] = await query.clone().orderBy("items.trashed").limit(2).select("items.id", "items.revision", "items.trashed");
  if (!first) return;
  if (second && !second.trashed) throw new ApiError(409, "Multiple references already match this capture");
  if (!first.trashed) return {id: first.id, revision: first.revision};

  const retained = () => tx("metis_items as retained").where({"retained.library": library, "retained.trashed": false});
  const archived = query.clone().where({"items.trashed": true}).whereNotNull("items.duplicate_of");
  compatibleArchived?.(archived, "items");
  const batchSize = 128;
  let after, match;
  for (;;) {
    const next = archived.clone().orderBy("items.id").limit(batchSize).select("items.id", "items.duplicate_of");
    if (after) next.where("items.id", ">", after);
    const rows = await next;
    if (!rows.length) break;
    after = rows.at(-1).id;
    const targets = await duplicateTargets(tx, library, rows.map(({id, duplicate_of: target}) => [id, target]));
    const ids = [...new Set(targets.values())].filter(id => id && id !== match?.id);
    if (ids.length) {
      const candidates = await retained().whereIn("retained.id", ids).select("retained.id", "retained.revision");
      if (candidates.length > 1 || (match && candidates.length)) {
        throw new ApiError(409, "Multiple retained references already match this capture");
      }
      match ??= candidates[0];
    }
    if (rows.length < batchSize) break;
  }
  if (!match) throw new ApiError(409, "Restore the matching reference from Trash before capturing it");
  if (compatibleRetained && !await compatibleRetained(retained().where("retained.id", match.id), "retained").first("retained.id")) {
    throw new ApiError(409, "The retained reference's type, DOI or ISBN conflicts with the capture. Review the matching copies");
  }
  return match;
}

function captureIdentifierMatches(tx, library, {kind, digest}) {
  return tx("metis_item_identifiers as identifiers")
    .join("metis_items as items", join => join.on("items.library", "identifiers.library").on("items.id", "identifiers.item"))
    .where({"identifiers.library": library, "identifiers.kind": kind, "identifiers.digest": digest});
}

function relatedCaptureTypes(type) {
  if (generalTypes.includes(type)) return cslItemTypes.filter(candidate => candidate !== type);
  if (type === "article") return [...generalTypes, ...articleTypes];
  return articleTypes.includes(type) ? [...generalTypes, "article"] : generalTypes;
}

function withoutDoi(tx, library, query, alias) {
  return query.whereNotExists(tx("metis_item_identifiers as doi")
    .where({"doi.library": library, "doi.kind": "doi"}).whereColumn("doi.item", alias + ".id"));
}

function compatibleEditions(incoming, existing) {
  return !incoming.length || !existing.length || incoming.some(value => existing.includes(value));
}

export async function findCaptureMatch(tx, library, data) {
  const [primary, url] = identifiers(data);
  // Older arXiv captures used generic types for the same stable preprint URL.
  const arxiv = "https://arxiv.org/abs/";
  const arxivAlias = data.URL?.startsWith(arxiv) && data.DOI === "10.48550/arxiv." + data.URL.slice(arxiv.length).toLowerCase();
  let captureIsbns;
  function compatibleUrlReference(query, alias, permittedTypes = [data.type]) {
    if (!arxivAlias) query.whereIn(referenceTypeValue(tx, alias + ".payload"), permittedTypes);
    captureIsbns ??= bookIsbns(data);
    if (captureIsbns.length) {
      const stored = tx("metis_item_isbns as isbn").where("isbn.library", library).whereColumn("isbn.item", alias + ".id");
      query.where(filter => filter.whereNotExists(stored.clone()).orWhereExists(stored.whereIn("isbn.isbn", captureIsbns)));
    }
    return query;
  }
  const historicalUrl = primary.kind === "url"
    ? {compatibleArchived: compatibleUrlReference, compatibleRetained: compatibleUrlReference} : undefined;
  const direct = await uniqueCaptureMatch(tx, library, captureIdentifierMatches(tx, library, primary), historicalUrl);
  if (direct || !url) return direct;

  function doiFreeUrlReference(query, alias, permittedTypes) {
    return withoutDoi(tx, library, compatibleUrlReference(query, alias, permittedTypes), alias);
  }
  const urlMatches = captureIdentifierMatches(tx, library, url);
  const sameType = await uniqueCaptureMatch(tx, library, doiFreeUrlReference(urlMatches.clone(), "items"),
    {compatibleRetained: doiFreeUrlReference});
  if (sameType || arxivAlias) return sameType;

  // The first capture may have had only the page title. A matching title and
  // URL can connect a generic capture to a more specific description.
  const types = relatedCaptureTypes(data.type);
  const titleEquals = tx.client.config.client === "pg" ? 'lower(??) collate "C" = lower(?) collate "C"'
    : "cast(lower(??) as binary) = cast(lower(?) as binary)";
  const eligible = doiFreeUrlReference(urlMatches, "items", types).whereRaw(titleEquals, ["items.title", data.title]);
  const candidate = await uniqueCaptureMatch(tx, library, eligible, {
    compatibleRetained: (query, alias) => doiFreeUrlReference(query, alias, [data.type, ...types])
  });
  const incoming = isbns(data.ISBN);
  if (!candidate || !incoming.length) return candidate;
  const {payload} = await tx("metis_items").where({library, id: candidate.id}).first("payload");
  if (compatibleEditions(incoming, isbns(JSON.parse(payload).ISBN))) return candidate;
}

export async function findCapturePdfMatch(tx, library, data, sha256) {
  const [identifier, url] = identifiers(data);
  if (!identifier) return;
  const types = [data.type, ...relatedCaptureTypes(data.type)];
  const sought = {...identifier, type: data.type};
  const transfer = await findHistoricalIdentifierMatch(tx, library, sought, {requireTransfer: true});
  let retained;
  if (transfer) {
    if (transfer.count !== 1 || transfer.item === data.id) return;
    retained = await tx("metis_items").where({library, id: transfer.item, trashed: false}).first("id", "revision", "payload");
  } else if (identifier.kind === "doi" && url) {
    const earlier = captureIdentifierMatches(tx, library, url).where("items.trashed", false).whereNot("items.id", data.id)
      .whereIn(referenceTypeValue(tx, "items.payload"), types)
      .whereExists(tx("metis_pdf_links as file").where({"file.library": library, "file.sha256": sha256})
        .whereColumn("file.item", "items.id"));
    const matches = await withoutDoi(tx, library, earlier, "items").limit(2).select("items.id", "items.revision", "items.payload");
    if (matches.length === 1) [retained] = matches;
  }
  if (!retained) return;
  const saved = JSON.parse(retained.payload);
  if (!types.includes(saved.type) || !managedPdfDigests(saved).has(sha256)) return;
  const isbnValues = transfer && saved.type === data.type ? bookIsbns : reference => isbns(reference.ISBN);
  if (!compatibleEditions(isbnValues(data), isbnValues(saved))) return;
  if (!transfer) {
    const reviewed = await findHistoricalIdentifierMatch(tx, library, sought);
    if (reviewed && (reviewed.count !== 1 || reviewed.item !== retained.id)) return;
  }

  const competing = captureIdentifierMatches(tx, library, identifier).where("items.trashed", false)
    .whereNotIn("items.id", [data.id, retained.id]);
  if (identifier.kind === "url") competing.where(referenceTypeValue(tx, "items.payload"), data.type);
  if (!await competing.first("items.id")) return retained;
}
