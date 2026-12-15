import {promisify} from "node:util";
import {deflateRaw, inflateRaw} from "node:zlib";
import {ApiError, uuid} from "./errors.mjs";
import {pdfLimits} from "./extract.mjs";
import {validPdfRects} from "./pdf-locations.mjs";

const compress = promisify(deflateRaw), decompress = promisify(inflateRaw);
const compressedLocationsLimit = 128 * 1024;
const expandedLocationsLimit = 8 * 1024 * 1024;

export async function packOcrLocations(pages) {
  const locations = pages.flatMap(({page, ocrWords}) => ocrWords?.length ? [[page, ocrWords]] : []);
  if (!locations.length) return "";
  const raw = Buffer.from(JSON.stringify(locations));
  if (raw.length > expandedLocationsLimit) return null;
  const packed = await compress(raw);
  return packed.length <= compressedLocationsLimit ? packed.toString("base64") : null;
}

async function unpackOcrLocations(encoded) {
  if (typeof encoded !== "string" || encoded.length > Math.ceil(compressedLocationsLimit / 3) * 4) return null;
  if (!encoded) return new Map();
  try {
    const packed = Buffer.from(encoded, "base64");
    if (packed.length > compressedLocationsLimit) return null;
    const raw = await decompress(packed, {maxOutputLength: expandedLocationsLimit});
    const locations = JSON.parse(raw);
    if (!Array.isArray(locations) || !locations.every(entry => Array.isArray(entry) && entry.length === 2 &&
      Number.isSafeInteger(entry[0]) && Array.isArray(entry[1]) && entry[1].every(word => word &&
        [word.start, word.end, word.leading, word.trailing].every(Number.isSafeInteger) && typeof word.line === "string" &&
        (word.rect === null || validPdfRects([word.rect]))))) return null;
    return new Map(locations);
  } catch { return null; }
}

async function compatibleExtraction(output, {sha256, pageRange}, profile) {
  if (!output) return;
  let result;
  try { result = JSON.parse(output); }
  catch { return; }
  if (result?.pdfExtraction?.profile !== profile || !Array.isArray(result.sources) || !Array.isArray(result.coverage)) return;
  const first = pageRange?.from ?? 1;
  for (const [index, source] of result.sources.entries()) {
    if (source?.sha256 !== sha256 || source.pages?.[0]?.page !== first || !Array.isArray(source.pages)) continue;
    const totalPages = result.coverage[index]?.totalPages;
    if (!Number.isSafeInteger(totalPages) || totalPages < first) continue;
    const last = Math.min(pageRange?.to ?? totalPages, totalPages, first + pdfLimits.maxPages - 1);
    const pages = source.pages.slice(0, last - first + 1);
    if (pages.some((page, offset) => page?.page !== first + offset || typeof page.text !== "string" || page.ocrFailed)) continue;
    // A snapshot can end early when extraction reached its document-wide text limit.
    if (pages.at(-1).page !== last && pages.reduce((length, page) => length + page.text.length, 0) !== pdfLimits.maxCharacters) continue;
    const locations = await unpackOcrLocations(result.pdfExtraction.locations?.[index]);
    if (!locations) continue;
    return {totalPages, pages: pages.map(page => {
      const ocrWords = locations.get(page.page);
      return ocrWords ? {...page, ocrWords} : page;
    })};
  }
}

export async function reusablePdfExtraction(db, library, source, profile) {
  const {sha256, pageRange} = source;
  const first = pageRange?.from ?? 1;
  const last = Math.min(pageRange?.to ?? first + pdfLimits.maxPages - 1, first + pdfLimits.maxPages - 1);
  const extracts = () => db("metis_jobs").where({library, mode: "extract", state: "succeeded"});
  const automatic = await extracts().where({index_sha: sha256}).first("id", "output");
  const snapshot = await compatibleExtraction(automatic?.output, source, profile);
  if (snapshot) return snapshot;

  // The text index points to the jobs that supplied these pages, including
  // explicit extractions of a later range in a long PDF.
  const producers = await db("metis_pdf_pages").where({library, sha256}).whereBetween("page", [first, last])
    .orderBy("page").limit(16).pluck("job");
  for (const id of [...new Set(producers)].filter(id => id !== automatic?.id).slice(0, 3)) {
    const job = await extracts().where({id}).first("output");
    const snapshot = await compatibleExtraction(job?.output, source, profile);
    if (snapshot) return snapshot;
  }
}

export function extractedSourceSummaries(sources) {
  return sources.map(({pages, ...source}, sourceIndex) => ({
    ...source, sourceIndex, pages: pages.length, firstPage: pages[0]?.page ?? null, lastPage: pages.at(-1)?.page ?? null
  }));
}

function pageParameter(value, fallback, min, max, name) {
  if (value == null) return fallback;
  const number = /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw new ApiError(400, `Invalid ${name}. Expected an integer from ${min} to ${max}`);
  return number;
}

function jsonValue(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

export async function extractedJobPages(db, library, id, options) {
  uuid(id);
  const sourceIndex = pageParameter(options.sourceIndex, 0, 0, 7, "sourceIndex");
  const after = pageParameter(options.after, 0, 0, 1_000_000, "after");
  const limit = pageParameter(options.limit, 1, 1, 4, "limit");
  const postgres = db.client.config.client === "pg";
  const source = postgres
    ? db.raw("output::jsonb -> 'sources' -> ?::integer as source", [sourceIndex])
    : db.raw("json_extract(output, ?) as source", [`$.sources[${sourceIndex}]`]);
  const mode = db.raw(postgres ? "input::jsonb ->> 'mode' as input_mode" : "json_unquote(json_extract(input, '$.mode')) as input_mode");
  const job = db("metis_jobs").where({library, id}).select("state", mode, source).as("job");
  const query = db.from(job).select("job.state", "job.input_mode");

  // Use the selected job output, since the search index can replace a page
  // with text from a later extraction and excludes pages with no text.
  if (postgres) {
    query.joinRaw("left join lateral jsonb_array_elements(job.source -> 'pages') as page(value) on (page.value ->> 'page')::integer > ?", [after])
      .select(db.raw("job.source - 'pages' as source_metadata, page.value as extracted_page, (page.value ->> 'page')::integer as page_number"));
  } else {
    query.joinRaw(`left join json_table(coalesce(job.source, json_object()), '$.pages[*]'
      columns (ordinal for ordinality, page_number int path '$.page')) as page
      on page.page_number > ?`, [after])
      .select(db.raw(`json_remove(job.source, '$.pages') as source_metadata,
        json_extract(job.source, concat('$.pages[', page.ordinal - 1, ']')) as extracted_page, page.page_number`));
  }
  const rows = await query.orderBy("page_number").limit(limit + 1);
  if (!rows.length) throw new ApiError(404, "Research job not found");
  const {state, input_mode: inputMode, source_metadata: metadata} = rows[0];
  const reference = jsonValue(metadata);
  if (state !== "succeeded" || inputMode !== "extract" || !reference) {
    throw new ApiError(409, "Choose a source from a completed extract job");
  }
  const pages = rows.slice(0, limit).filter(row => row.extracted_page != null).map(row => jsonValue(row.extracted_page));
  return {id, sourceIndex, ...reference, pages, next: rows.length > limit ? pages.at(-1).page : null};
}
