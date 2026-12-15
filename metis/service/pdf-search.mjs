import {createHash} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {tagDigest} from "./tags.mjs";

const digestFormat = /^[a-f0-9]{64}$/;
const segmenter = new Intl.Segmenter("und", {granularity: "word"});
const normalise = word => word.normalize("NFKC").toLowerCase();
const termDigest = word => createHash("sha256").update(word).digest("hex").slice(0, 32);
const limit = 50;
const selectiveLimit = 4096;
const maxQueryTerms = 12;
const specificityScale = 1000;
const searchTimeout = 5000;

function* words(text) {
  for (const {segment, index, isWordLike} of segmenter.segment(text)) {
    if (isWordLike && segment.length <= 96) yield {word: normalise(segment), index};
  }
}

function isManagedPdf(file) {
  return typeof file?.sha256 === "string" && digestFormat.test(file.sha256) &&
    ((typeof file.contentType === "string" && file.contentType.toLowerCase() === "application/pdf") ||
      [file.name, file.path].some(value => typeof value === "string" && /\.pdf$/i.test(value)));
}

export function managedPdfDigests(data) {
  const digests = new Set();
  if (Array.isArray(data.attachments)) {
    for (const file of data.attachments) if (isManagedPdf(file)) digests.add(file.sha256);
  }
  return digests;
}

async function activePdfCopies(tx, library, attachment, limit) {
  const copies = [];
  const pageSize = 32;
  let after;
  for (;;) {
    const query = tx("metis_pdf_links as file").where({"file.library": library, "file.sha256": attachment, "items.trashed": false})
      .join("metis_items as items", join => join.on("items.library", "file.library").on("items.id", "file.item"))
      .select("items.id", "items.payload").orderBy("file.item").limit(pageSize);
    if (after) query.where("file.item", ">", after);
    const batch = await query;
    for (const row of batch) {
      // The digest index also includes files recorded as non-PDF attachments.
      const {attachments} = JSON.parse(row.payload);
      const file = Array.isArray(attachments) && attachments.find(file => file?.sha256 === attachment && isManagedPdf(file));
      if (!file) continue;
      copies.push({id: row.id, file});
      if (copies.length === limit) return copies;
    }
    if (batch.length < pageSize) return copies;
    after = batch.at(-1).id;
  }
}

export async function activePdfReferences(tx, library, attachment, limit) {
  return (await activePdfCopies(tx, library, attachment, limit)).map(({id}) => id);
}

export async function activePdfFile(tx, library, attachment) {
  return (await activePdfCopies(tx, library, attachment, 1))[0]?.file;
}

function attachmentDigests(data) {
  if (!Array.isArray(data.attachments)) return new Set();
  return new Set(data.attachments.map(file => file?.sha256).filter(hash => typeof hash === "string" && digestFormat.test(hash)));
}

export async function updatePdfLinks(tx, library, item, data, previous) {
  const current = attachmentDigests(data);
  const query = tx("metis_pdf_links").where({library, item});
  const existing = previous ? attachmentDigests(previous) : new Set((await query.clone().select("sha256")).map(row => row.sha256));
  const removed = [...existing].filter(sha256 => !current.has(sha256));
  const added = [...current].filter(sha256 => !existing.has(sha256));
  for (let offset = 0; offset < removed.length; offset += 500) {
    await query.clone().whereIn("sha256", removed.slice(offset, offset + 500)).delete();
  }
  for (let offset = 0; offset < added.length; offset += 500) {
    await tx("metis_pdf_links").insert(added.slice(offset, offset + 500).map(sha256 => ({library, item, sha256})));
  }
}

export async function indexExtractedPages(tx, library, job) {
  if (job.state !== "succeeded" || job.mode !== "extract" || !job.output) return [];
  const indexed = new Map();
  for (const source of JSON.parse(job.output).sources ?? []) {
    const {sha256} = source;
    for (const {page, text, method, truncated} of source.pages) {
      if (!text) continue;
      const key = {library, sha256, page};
      const current = await tx("metis_pdf_pages").where(key).first("created_ms", "job", "truncated");
      if (current) {
        // Full text wins over truncated text. For equal coverage use a
        // deterministic order so restore and shard replay agree.
        const newer = Number(current.created_ms) - Number(job.created_ms) || current.job.localeCompare(job.id);
        if ((!current.truncated && truncated) || (Boolean(current.truncated) === truncated && newer >= 0)) continue;
        await tx("metis_pdf_terms").where(key).delete();
      }
      const passage = {...key, text, method, truncated, created_ms: job.created_ms, job: job.id};
      await tx("metis_pdf_pages").insert(passage).onConflict(["library", "sha256", "page"])
        .merge(["text", "method", "truncated", "created_ms", "job"]);
      const terms = [...new Set(Array.from(words(text), entry => entry.word))];
      for (let first = 0; first < terms.length; first += 500) {
        await tx("metis_pdf_terms").insert(terms.slice(first, first + 500).map(word => ({...key, term: termDigest(word)})));
      }
      indexed.set(sha256, source.itemId);
    }
  }
  return [...indexed].map(([sha256, itemId]) => ({sha256, itemId}));
}

function readCursor(value) {
  if (!value || value.length > 250 || !/^[\w-]+$/.test(value)) throw new ApiError(400, "Invalid PDF search cursor");
  try {
    const key = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(key) || key.length !== 3 || typeof key[1] !== "string" || !digestFormat.test(key[1]) ||
        !Number.isSafeInteger(key[2]) || key[2] < 1) throw new Error();
    uuid(key[0]);
    return key;
  } catch { throw new ApiError(400, "Invalid PDF search cursor"); }
}

function excerpt(text, terms) {
  let match = 0;
  for (const {word, index} of words(text)) {
    if (terms.has(word)) { match = index; break; }
  }
  const start = Math.max(0, match - 65);
  const end = Math.min(text.length, start + 210);
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

async function searchTerms(db, library, terms, {requireAll = true} = {}) {
  const hashes = [...terms].sort((a, b) => b.length - a.length).map(termDigest);
  // Small index-only samples let common terms follow selective terms
  // without counting the entire library or relying on engine statistics.
  const probes = hashes.map((term, position) => {
    const sample = db("metis_pdf_terms").where({library, term})
      .limit(selectiveLimit + 1).select(db.raw("1")).as("sample");
    return db.from(sample).select({position: db.raw("?", [position])}).count("* as count");
  });
  const counts = await (probes.length === 1 ? probes[0] : db.unionAll(probes, true))
    .timeout(searchTimeout, {cancel: true});
  if (requireAll && counts.some(row => Number(row.count) === 0)) return [];
  return counts.filter(row => Number(row.count) > 0)
    .sort((a, b) => Number(a.count) - Number(b.count) || Number(a.position) - Number(b.position))
    .map(row => ({digest: hashes[Number(row.position)], count: Number(row.count)}));
}

function pdfQueryTerms(query) {
  if (typeof query !== "string" || query.length > 300) throw new ApiError(400, "PDF search text can contain up to 300 characters");
  const terms = new Set(Array.from(words(query), entry => entry.word));
  if (terms.size > maxQueryTerms) throw new ApiError(400, `Use up to ${maxQueryTerms} different PDF search terms`);
  return terms;
}

function filterPdfLinks(db, pages, library, collectionId, tagHash) {
  if (collectionId) pages.whereIn("link.item", db("metis_collection_items").where({library, collection: collectionId}).select("item"));
  if (tagHash) pages.whereIn("link.item", db("metis_item_tags").where({library, digest: tagHash}).select("item"));
  return pages.whereNotIn("link.item", db("metis_items").where({library, trashed: true}).select("id"));
}

export async function searchPdfs(db, library, query, {after, collection, tag} = {}) {
  const terms = pdfQueryTerms(query);
  const cursor = after == null ? null : readCursor(after);
  const collectionId = collection ? uuid(collection) : null;
  const tagHash = tag?.trim() ? tagDigest(tag) : null;
  if (!terms.size) return {hits: [], next: null};
  return db.transaction(tx => readHits(tx, library, terms, {cursor, collectionId, tagHash}), {
    isolationLevel: "repeatable read"
  });
}

export async function selectResearchPdfs(db, library, {query, collection, tag, limit: sourceLimit}) {
  const terms = pdfQueryTerms(query);
  if (!terms.size) throw new ApiError(400, "Enter PDF search terms containing letters or numbers");
  const tagHash = tag ? tagDigest(tag) : null;
  return db.transaction(async tx => {
    const found = await searchTerms(tx, library, terms, {requireAll: false});
    if (!found.length) return [];
    const eligibleLinks = sha256 => filterPdfLinks(tx, tx("metis_pdf_links as link").where({"link.library": library})
      .whereColumn("link.sha256", sha256), library, collection, tagHash);
    // A matched word outweighs the largest possible specificity bonus.
    const weighted = found.map(({digest, count}) => ({digest, verify: found.length > 1 && count > selectiveLimit,
      score: 1 + maxQueryTerms * specificityScale + Math.round(specificityScale / Math.sqrt(count))}));
    // Rank each digest by its strongest page. This avoids filling the source
    // list with pages from one long PDF or copies of the same attachment.
    const candidates = weighted.map(({digest, score, verify}) => {
      // Probe a link from each posting so the term index can stop at the
      // sample limit without first joining and sorting the whole corpus.
      const link = eligibleLinks("term.sha256").select(tx.raw("1")).limit(1);
      return tx("metis_pdf_terms as term").where({"term.library": library, "term.term": digest})
        .whereRaw("1 = (?)", [link])
        .select("term.sha256", "term.page", tx.raw("cast(? as decimal(10, 0)) as term_score", [verify ? 0 : score]))
        .orderBy(["term.sha256", "term.page"]).limit(selectiveLimit);
    });
    const matches = (candidates.length === 1 ? candidates[0] : tx.unionAll(candidates, true)).as("matches");
    const pages = tx.from(matches).select("sha256", "page").sum("term_score as sampled_score")
      .groupBy("sha256", "page").as("pages");
    // A page admitted by a rare word can lie outside another word's sample.
    // Recheck sampled-out words with indexed page probes before ranking it.
    const probes = weighted.filter(({verify}) => verify).map(({digest, score}) => tx("metis_pdf_terms")
      .where({library, term: digest}).whereColumn("sha256", "pages.sha256").whereColumn("page", "pages.page")
      .select(tx.raw("cast(? as decimal(10, 0))", [score])).limit(1));
    const score = tx.raw("sampled_score" + probes.map(() => " + coalesce((?), 0)").join("") + " as score", probes);
    const scored = tx.from(pages).select("sha256", "page", score).as("scored");
    const ranked = tx.from(scored).select("sha256", "page", "score", tx.raw(
      "row_number() over (partition by sha256 order by score desc, page) as position"
    )).as("ranked");
    const item = eligibleLinks("ranked.sha256").select("link.item").orderBy("link.item").limit(1);
    return tx.from(ranked).where({position: 1})
      .orderBy([{column: "score", order: "desc"}, "page", "sha256"])
      .select({itemId: item, sha256: "sha256", matchedPage: "page"}).limit(sourceLimit).timeout(searchTimeout, {cancel: true});
  }, {isolationLevel: "repeatable read"});
}

async function readHits(db, library, terms, {cursor, collectionId, tagHash}) {
  const [first, ...rest] = await searchTerms(db, library, terms);
  if (!first) return {hits: [], next: null};
  // Cap the derived table before any joins or term probes. The count and
  // the page query share a snapshot, so the cap includes every posting.
  const pages = first.count <= selectiveLimit
    ? db.from(db("metis_pdf_terms").where({library, term: first.digest})
      .select("library", "sha256", "page").limit(selectiveLimit).as("term"))
    : db("metis_pdf_terms as term").where({"term.library": library, "term.term": first.digest});
  pages
    .join("metis_pdf_links as link", join => join.on("link.library", "term.library").on("link.sha256", "term.sha256"));
  for (const {digest: term} of rest) {
    // Keep additional words as primary-key probes against the candidate
    // pages, including when one of those words occurs throughout the library.
    const lookup = db("metis_pdf_terms as more").where({"more.library": library, "more.term": term})
      .whereColumn("more.sha256", "term.sha256").whereColumn("more.page", "term.page").select(db.raw("1")).limit(1);
    pages.whereRaw("1 = (?)", [lookup]);
  }
  filterPdfLinks(db, pages, library, collectionId, tagHash);
  if (cursor) pages.whereRaw("(link.item, link.sha256, term.page) > (?, ?, ?)", cursor);
  const pageKeys = pages.orderBy(["link.item", "link.sha256", "term.page"]).limit(limit + 1)
    .select("link.library", "link.item", "link.sha256", "term.page").as("matches");
  // Read page text only after applying the filters, ordering and limit.
  const rows = await db.from(pageKeys)
    .join("metis_items as item", join => join.on("item.library", "matches.library").on("item.id", "matches.item"))
    .join("metis_pdf_pages as page", join => join.on("page.library", "matches.library")
      .on("page.sha256", "matches.sha256").on("page.page", "matches.page"))
    .orderBy(["matches.item", "matches.sha256", "matches.page"])
    .select("matches.item as itemId", "item.title", "matches.sha256", "matches.page", "page.text", "page.method")
    .timeout(searchTimeout, {cancel: true});
  const hits = rows.slice(0, limit).map(({text, ...row}) => ({...row, snippet: excerpt(text, terms)}));
  const last = hits.at(-1);
  const next = rows.length > limit ? Buffer.from(JSON.stringify([last.itemId, last.sha256, last.page])).toString("base64url") : null;
  return {hits, next};
}
