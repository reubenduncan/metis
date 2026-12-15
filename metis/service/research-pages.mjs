import {ApiError, uuid} from "./errors.mjs";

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
