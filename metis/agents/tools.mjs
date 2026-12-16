import {createHash} from "node:crypto";
import {McpServer} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import * as Y from "yjs";
import {MetisRequestError} from "./api.mjs";
import {maxChangeWaitSeconds} from "../service/changes.mjs";
import {extractedSourceSummaries} from "../service/research-pages.mjs";

const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const idempotencyKey = uuid.describe("A new UUID for this action. Use the same UUID when retrying the same request.");
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const noteRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(4000).describe("Pass the previous tool result's next value.");
const duplicateKind = z.enum(["doi", "isbn", "url"]).default("doi");
const duplicateKey = z.union([digest, z.string().regex(/^\d{13}$/)]);
const question = z.string().trim().max(2000);
const metadata = z.looseObject({
  type: z.string().trim().min(1).describe("CSL item type, for example book or article-journal."),
  title: z.string().trim().min(1)
});
const catalogueSource = z.object({provider: z.enum(["Crossref", "DataCite"]), url: z.url()});
const cluster = z.strictObject({
  id: z.string().min(1).max(240),
  noteIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  references: z.array(z.strictObject({
    id: uuid, locator: z.string().min(1).max(240).optional(), label: z.string().min(1).max(80).optional(),
    prefix: z.string().min(1).max(1000).optional(), suffix: z.string().min(1).max(1000).optional(),
    "suppress-author": z.boolean().optional()
  })).min(1).max(100)
});
const pdfPage = z.number().int().min(1).max(1_000_000);
const pageRange = z.strictObject({from: pdfPage, to: pdfPage})
  .refine(range => range.to >= range.from, "The end page must follow or equal the start page.");
const pdfSource = z.strictObject({itemId: uuid, sha256: digest, pageRange: pageRange.optional()});
const annotationText = z.string().max(10_000);
const nonblankAnnotationText = annotationText.refine(text => Boolean(text.trim()), "Supply text.");
const coordinate = z.number().gt(-10_000_000).lt(10_000_000);
const rectangle = z.tuple([coordinate, coordinate, coordinate, coordinate])
  .describe("PDF page coordinates in the order xMin, yMin, xMax, yMax.");
const annotationContent = z.discriminatedUnion("kind", [
  z.strictObject({kind: z.literal("page-note"), comment: nonblankAnnotationText}),
  z.strictObject({kind: z.literal("highlight"), quote: nonblankAnnotationText, comment: annotationText.optional(),
    rects: z.array(rectangle).min(1).max(64)})
]);
const captureReceiptId = uuid.describe("The idempotency key originally sent to capture_reference with this credential.");
// Leave room for the JSON-RPC envelope inside the Streamable HTTP request limit.
const pdfInputs = {
  base64: z.string().min(4).max(2_097_152, "For PDFs larger than 1.5 MiB, use the binary REST upload.")
    .describe("The PDF bytes as standard, padded base64 without whitespace. Up to 1.5 MiB before encoding."),
  filename: z.string().min(1).max(350).optional().describe("The original filename, such as Article.pdf."),
  idempotencyKey
};
function pdfUpload(base64, filename) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw new MetisRequestError("Expected standard base64 PDF bytes.", {status: 400});
  return {sha256: createHash("sha256").update(bytes).digest("hex"), pdf: {bytes, filename}};
}
const requestFilters = {after: cursor.optional(), collection: uuid.optional(), tag: z.string().max(150).optional()};

function toolResult(value, isError = false) {
  return {content: [{type: "text", text: JSON.stringify(value)}], ...(isError ? {isError} : {structuredContent: value})};
}

function researchOverview(job) {
  if (job.input.mode !== "extract" || !job.result) return job;
  const {sources, extractedSources, ...result} = job.result;
  if (extractedSources) return {...job, result: {...result, sources: extractedSources}};
  if (!Array.isArray(sources)) return job;
  return {...job, result: {...result, sources: extractedSourceSummaries(sources)}};
}

export function libraryTools(request, actor, changes, requestSignal) {
  const server = new McpServer({name: "metis", version: "0.1.0"}, {
    instructions: "These tools use one Metis library. Get the latest revision before editing. Use new UUIDs for new write actions and reuse their keys when retrying. PDF evidence identifies the immutable attachment and its page.",
    ...(changes?.subscribe && {capabilities: {resources: {subscribe: true}}})
  });
  if (changes && actor.role !== "capture") {
    server.registerResource("library-changes", changes.uri, {
      description: "The current library change cursor. Replay receipts with list_library_changes.",
      mimeType: "application/json"
    }, async uri => ({contents: [{uri: uri.href, mimeType: "application/json",
      text: JSON.stringify({cursor: await changes.cursor()})}]}));
  }
  function tool(name, description, schema, handler, {write = false, destructive = false, external = false, idempotent = true} = {}) {
    server.registerTool(name, {
      description, inputSchema: schema, annotations: {
        readOnlyHint: !write, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: external
      }
    }, async (input, context) => {
      const signal = requestSignal && context.signal ? AbortSignal.any([requestSignal, context.signal]) : requestSignal ?? context.signal;
      const call = (path, options) => request(path, {...options, signal});
      try { return toolResult(await handler(input, call)); }
      catch (error) {
        return toolResult(error instanceof MetisRequestError ? {
          error: error.message, status: error.status, details: error.details, retryAfter: error.retryAfter
        } : {error: "Metis could not produce the requested tool result."}, true);
      }
    });
  }
  const empty = z.strictObject({});

  if (actor.role !== "reader") {
    tool("get_write_receipt", "Recover the committed library change receipt for an idempotency key, for example after losing the write response. Capture credentials can recover their own receipts.",
      z.strictObject({idempotencyKey: uuid.describe("The UUID sent with the original write.")}),
      ({idempotencyKey: key}, call) => call("/receipts/" + key));
    tool("capture_reference", "Save CSL metadata from an external source or reuse the unique DOI or URL match. Returns the reference ID.",
      z.strictObject({data: metadata, idempotencyKey}),
      ({data, idempotencyKey: key}, call) => call("/capture", {method: "POST", body: data, key}), {write: true});
    const attachment = actor.role === "capture" ? z.strictObject({...pdfInputs, captureReceiptId}) :
      z.strictObject({...pdfInputs, itemId: uuid.optional(), captureReceiptId: captureReceiptId.optional()})
        .refine(input => Boolean(input.itemId) !== Boolean(input.captureReceiptId), "Supply one itemId or captureReceiptId.");
    tool("attach_pdf", "Save a PDF of up to 1.5 MiB from bytes you already have. Returns the reference ID and SHA-256 for start_research. For larger files, use the binary REST upload.",
      attachment, ({itemId, captureReceiptId, base64, filename, idempotencyKey: key}, call) => {
        const {sha256, pdf} = pdfUpload(base64, filename);
        const target = itemId ? "/items/" + itemId : "/capture/" + captureReceiptId;
        return call(target + "/pdf/" + sha256, {method: "PUT", pdf, key});
      }, {write: true});
    if (actor.zoteroTranslation) {
      tool("preview_web_reference", "Ask the configured Zotero translation service to identify one reference from a public HTTPS page.",
        z.strictObject({url: z.url({protocol: /^https$/}).max(4000)}),
        (body, call) => call("/capture/translate", {method: "POST", body}), {external: true});
    }
  }
  if (actor.role === "capture") return server;
  if (actor.role !== "reader") {
    tool("import_pdf", "Create a document reference from a PDF of up to 1.5 MiB. Metis indexes the text and returns the reference ID and SHA-256 for start_research. Supply a new reference ID and reuse it with the same idempotency key on retry.",
      z.strictObject({...pdfInputs, id: uuid}), ({id, base64, filename, idempotencyKey: key}, call) => {
        const {sha256, pdf} = pdfUpload(base64, filename);
        return call("/pdf-imports/" + id + "/" + sha256, {method: "PUT", pdf, key});
      }, {write: true});
  }

  tool("library_info", "Read the library credential role and available research modes.", empty, async (_, call) => {
    const [session, research] = await Promise.all([call("/session"), call("/research/capabilities")]);
    return {session, research};
  });
  tool("search_references", "Search bibliographic fields or list references. Returns IDs, revisions and an optional next cursor.",
    z.strictObject({q: z.string().max(500).optional(), ...requestFilters,
      mode: z.enum(["metadata", "title"]).default("metadata"), view: z.enum(["active", "trash"]).optional()}),
    (query, call) => call("/items", {query}));
  tool("get_reference", "Read a reference's CSL metadata, library details, revision and managed attachment digests.",
    z.strictObject({id: uuid}), ({id}, call) => call("/items/" + id));
  tool("list_duplicate_groups", "Find groups of active references sharing a DOI, ISBN or normalized URL. Use next as after with the same kind to read another page.",
    z.strictObject({kind: duplicateKind, after: duplicateKey.optional()}), (query, call) => call("/duplicates", {query}));
  tool("list_duplicate_group_references", "Read the active copies and their current revisions. Use a key and kind from list_duplicate_groups and pass next as after to read another page.",
    z.strictObject({key: duplicateKey, kind: duplicateKind, after: uuid.optional()}),
    ({key, ...query}, call) => call("/duplicates/" + key, {query}));
  tool("resolve_reference_link", "Resolve a reference, PDF, or exact annotation in this library after a transfer. Include its DOI, ISBNs, or URL fingerprint and type. An annotation ID requires its PDF digest. The returned id owns the annotation. If the PDF is on another reference, attachmentItem identifies the reference supplying the exact bytes.",
    z.strictObject({id: uuid, attachment: digest.optional(), annotation: uuid.optional(), doi: z.string().max(500).optional(),
      isbn: z.string().regex(/^\d{13}(?:,\d{13}){0,7}$/).optional().describe("Comma-separated canonical ISBN-13 values from the link."),
      urlDigest: digest.optional(), type: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional()}),
    ({id, ...query}, call) => call("/items/" + id + "/link", {query}));
  tool("resolve_zotero_link", "Convert a Zotero item, PDF page, or annotation URL to stable Metis identifiers in the current library.",
    z.strictObject({url: z.string().trim().min(1).max(512)}), (query, call) => call("/zotero-links", {query}));
  tool("search_pdf_text", "Search text or OCR from the library's PDFs. Results give an item ID, attachment digest, page and excerpt.",
    z.strictObject({q: z.string().trim().min(1).max(300), ...requestFilters}), (query, call) => call("/search", {query}));
  tool("list_collections", "List collections and parent IDs. Use a collection ID to scope a search.",
    z.strictObject({after: uuid.optional()}), (query, call) => call("/collections", {query}));
  tool("list_library_changes", "Read up to 100 change receipts. Pass through to replay a fixed checkpoint, or wait to follow new changes. Continue from the last applied receipt's cursor. Keep through fixed until next is null.",
    z.strictObject({after: z.string().regex(/^\d{1,19}$/).default("0"), through: z.string().regex(/^\d{1,19}$/).optional()
      .describe("Inclusive checkpoint from the library changes resource."), wait: z.number().int().min(1).max(maxChangeWaitSeconds)
      .optional().describe("Seconds to wait when caught up. An idle wait returns an empty changes array.")})
      .refine(({through, wait}) => through === undefined || wait === undefined, "Choose a fixed checkpoint or a wait."),
    (query, call) => call("/changes", {query, ...(query.wait && {timeoutMs: (query.wait + 5) * 1000})}));
  tool("find_sources", "Look up a DOI or search scholarly publications, preprints and datasets in the configured catalogues.",
    z.strictObject({doi: z.string().trim().min(1).max(500).optional(), q: z.string().trim().min(1).max(300).optional()})
      .refine(input => Boolean(input.doi) !== Boolean(input.q), "Supply a DOI or a search query."),
    (query, call) => call("/discovery", {query}), {external: true});
  if (actor.role !== "reader") {
    tool("save_discovery_result", "Save a candidate from find_sources or a completed discovery job with its catalogue evidence. Pass the candidate with its offer.",
      z.strictObject({candidate: z.object({data: metadata, evidence: catalogueSource, sources: z.array(catalogueSource).max(2).optional(),
        offer: z.string().max(60)}), idempotencyKey}),
      ({candidate, idempotencyKey: key}, call) => call("/discovery/save", {method: "POST", body: candidate, key}), {write: true});
  }
  if (actor.pmcPdfs) {
    tool("find_pmc_pdfs", "Find reusable PDF versions in PubMed Central for the DOI saved on this reference.",
      z.strictObject({itemId: uuid}), ({itemId}, call) => call("/items/" + itemId + "/pmc-pdfs"), {external: true});
    if (actor.role !== "reader") {
      tool("import_pmc_pdf", "Download and attach a version selected from find_pmc_pdfs. Returns the reference ID and SHA-256 for start_research.",
        z.strictObject({itemId: uuid, doi: z.string().max(500), versionedId: z.string().regex(/^PMC[1-9]\d{0,11}\.[1-9]\d{0,5}$/),
          checksum: z.string().regex(/^[a-f0-9]{32}$/), idempotencyKey}),
        ({itemId, idempotencyKey: key, ...body}, call) => call("/items/" + itemId + "/pmc-pdfs", {method: "POST", body, key, timeoutMs: 75000}),
        {write: true, external: true});
    }
  }
  if (actor.arxivPdfs) {
    tool("find_arxiv_pdf", "Check the reuse license for the arXiv version saved on a reference, or specify a version number. An offer enables import.",
      z.strictObject({itemId: uuid, version: z.number().int().min(1).max(999999).optional()}),
      ({itemId, version}, call) => call("/items/" + itemId + "/arxiv-pdf", {query: {version}}), {external: true});
    if (actor.role !== "reader") {
      tool("import_arxiv_pdf", "Attach the PDF from find_arxiv_pdf. If paced, retry with the same offer and idempotency key after the indicated wait.",
        z.strictObject({itemId: uuid, offer: z.string().min(1).max(1600), idempotencyKey}),
        ({itemId, offer, idempotencyKey: key}, call) => call("/items/" + itemId + "/arxiv-pdf",
          {method: "POST", body: {offer}, key, timeoutMs: 75000}), {write: true, external: true});
    }
  }
  tool("read_shared_note", "Read plain text from a reference's collaborative note. Use sinceRevision and wait to follow live edits, or atRevision and after to read the rest of a consistent revision.",
    z.strictObject({id: uuid,
      after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0).describe("Text offset from the previous page's next value."),
      atRevision: noteRevision.optional().describe("Require the revision returned with the previous page. Restart at offset 0 after a conflict."),
      sinceRevision: noteRevision.optional().describe("The last observed note revision. Read from offset 0 when it changes or resets."),
      wait: z.number().int().min(1).max(maxChangeWaitSeconds).optional()
        .describe("Seconds to wait with sinceRevision. An idle read returns unchanged and the same revision.")})
      .refine(({sinceRevision, wait}) => sinceRevision !== undefined || wait === undefined, "Supply sinceRevision when waiting.")
      .refine(({sinceRevision, atRevision, after}) => sinceRevision === undefined || (after === 0 && atRevision === undefined),
        "Start at offset 0 and omit atRevision when following note changes."),
    async ({id, after, atRevision, sinceRevision, wait}, call) => {
      const path = "/notes/" + id;
      const state = sinceRevision === undefined ? await call(path) : await call(path + "/changes", {
        query: {after: sinceRevision, wait}, allowNoContent: true, ...(wait && {timeoutMs: (wait + 5) * 1000})
      });
      if (state === null) return {id, revision: sinceRevision, unchanged: true};
      const {revision, snapshot} = state;
      if (atRevision !== undefined && atRevision !== revision) {
        throw new MetisRequestError("The shared note changed. Restart with the first page.", {status: 409, details: {revision}});
      }
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
        const text = doc.getText("body").toString();
        let end = Math.min(text.length, after + 16000);
        if (end < text.length && /[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--;
        return {id, revision, text: text.slice(after, end), next: end < text.length ? end : null};
      } finally { doc.destroy(); }
    });
  tool("list_page_annotations", "Read highlights and comments from a PDF attachment and optional page. Supply focus to include an exact annotation independently of the result page.",
    z.strictObject({id: uuid, attachment: digest, page: pdfPage.optional(), after: cursor.optional(), focus: uuid.optional()}),
    ({id, ...query}, call) => call("/items/" + id + "/annotations", {query}));
  tool("citation_styles", "List installed citation styles, locales and bundle revisions.", empty, (_, call) => call("/citations/styles"));
  tool("render_citations", "Render ordered citation clusters and their bibliography, and return the portable citation marker.",
    z.strictObject({style: z.string().min(1).max(200).default("apa"), locale: z.string().min(1).max(40).default("en-US"),
      clusters: z.array(cluster).min(1).max(100)}),
    async (input, call) => {
      const {styleVersion, localeVersion} = await call("/citations/styles");
      const {marker} = await call("/citations/export", {method: "POST", body: {...input, version: 1, styleVersion, localeVersion}});
      const output = await call("/citations/render", {method: "POST", body: {marker}});
      return {...output, marker};
    });
  tool("relink_citations", "Relink document-ordered portable occurrence markers to this library. Returns unresolved sources and updated markers.",
    z.strictObject({markers: z.array(z.string().min(1).max(2_000_000)).min(1).max(100)}),
    (body, call) => call("/citations/relink", {method: "POST", body}));
  tool("list_research_jobs", "Page through the shared research history from newest to oldest.",
    z.strictObject({after: cursor.optional()}), (query, call) => call("/jobs", {query}));
  tool("get_research_job", "Read a job's status, findings, verified evidence and metadata proposals. Saved page notes include annotation anchors in savedEvidence. Deferred jobs include retryAt in Unix milliseconds. Extract jobs list source indexes for read_extracted_pages.",
    z.strictObject({id: uuid}), async ({id}, call) => researchOverview(await call("/jobs/" + id, {query: {includePageText: false}})));
  tool("read_extracted_pages", "Read text and extraction methods from a completed extract job. Pass the returned next value as after until next is null.",
    z.strictObject({id: uuid, sourceIndex: z.number().int().min(0).max(7).default(0),
      after: z.number().int().min(0).max(1_000_000).default(0), limit: z.number().int().min(1).max(4).default(1)}),
    async ({id, sourceIndex, after, limit}, call) => {
      try { return await call("/jobs/" + id + "/pages", {query: {sourceIndex, after, limit}}); }
      catch (error) {
        // Older services return the same immutable data on the full job route.
        if (!(error instanceof MetisRequestError) || error.status !== 404 || error.message !== "Unknown route") throw error;
      }
      const job = await call("/jobs/" + id);
      const source = job.input.mode === "extract" && job.result?.sources?.[sourceIndex];
      if (job.state !== "succeeded" || !source) throw new MetisRequestError("Choose a source from a completed extract job.");
      const {pages: extracted, ...reference} = source;
      const available = extracted.filter(page => page.page > after).slice(0, limit + 1);
      const pages = available.slice(0, limit);
      return {id, sourceIndex, ...reference, pages, next: available.length > limit ? pages.at(-1).page : null};
    });
  if (actor.role === "reader") return server;

  tool("create_reference", "Create a reference with a new UUID and CSL metadata. Use capture_reference for DOI or URL deduplication.",
    z.strictObject({id: uuid, data: metadata, idempotencyKey}),
    ({id, data, idempotencyKey: key}, call) => call("/items/" + id, {method: "PUT", body: {baseRevision: 0, data}, key}),
    {write: true});
  tool("edit_reference", "Patch bibliographic fields at a known revision. Disjoint edits merge, and changes to the same field report a conflict.",
    z.strictObject({id: uuid, baseRevision: revision, fields: z.record(z.string(), z.unknown()),
      removeFields: z.array(z.string().min(1)).max(100).optional(), idempotencyKey}),
    ({id, idempotencyKey: key, ...body}, call) => call("/items/" + id, {method: "PATCH", body, key}),
    {write: true, destructive: true});
  tool("archive_duplicate", "After comparing both copies, move one reference to recoverable Trash and redirect its citations to the retained reference. Its original attachments, notes and annotations remain available. Supply both current revisions.",
    z.strictObject({id: uuid.describe("The reference to archive."), baseRevision: revision,
      target: uuid.describe("The reference to retain."), targetRevision: revision, idempotencyKey}),
    ({id, idempotencyKey: key, ...body}, call) => call("/items/" + id + "/duplicate", {method: "PUT", body, key}),
    {write: true, destructive: true});
  tool("set_reference_trash", "Move a reference to recoverable Trash or restore it at its current revision. Restoring an archived duplicate removes its citation redirect. Use search_references with view trash to find recoverable references.",
    z.strictObject({id: uuid, baseRevision: revision, trashed: z.boolean().describe("True moves the reference to Trash. False restores it."), idempotencyKey}),
    ({id, idempotencyKey: key, ...body}, call) => call("/items/" + id + "/trash", {method: "PUT", body, key}),
    {write: true, destructive: true});
  tool("add_reference_to_collection", "Add a reference to an existing collection.",
    z.strictObject({collection: uuid, id: uuid, idempotencyKey}),
    ({collection, id, idempotencyKey: key}, call) => call("/collections/" + collection + "/items/" + id, {method: "PUT", key}),
    {write: true});
  tool("append_shared_note", "Append exact text to a reference's collaborative note. Include a newline when starting a new paragraph.",
    z.strictObject({id: uuid, text: z.string().min(1).max(65_536), idempotencyKey}),
    ({id, text, idempotencyKey: key}, call) => call("/notes/" + id + "/append", {method: "POST", key, body: {text}}),
    {write: true});
  tool("write_page_annotation", "Create or edit a shared PDF page note or highlight. Use a new annotation ID and base revision 0 to create. Read the current revision with list_page_annotations before editing. Use a page note when you have a page number and comment.",
    z.strictObject({id: uuid, annotationId: uuid, attachment: digest, page: pdfPage, content: annotationContent,
      baseRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), idempotencyKey}),
    ({id, annotationId, content, idempotencyKey: key, ...anchor}, call) =>
      call("/items/" + id + "/annotations/" + annotationId, {method: "PUT", key, body: {...anchor, ...content}}),
    {write: true, destructive: true});
  tool("delete_page_annotation", "Delete a shared PDF annotation at its current revision. Get the annotation ID and revision with list_page_annotations.",
    z.strictObject({id: uuid, annotationId: uuid, baseRevision: revision, idempotencyKey}),
    ({id, annotationId, baseRevision, idempotencyKey: key}, call) =>
      call("/items/" + id + "/annotations/" + annotationId, {method: "DELETE", key, body: {baseRevision}}),
    {write: true, destructive: true});
  tool("save_research_evidence_note", "Save a finding from get_research_job as a shared page note on its cited PDF. Supply the zero-based finding and evidence indexes. A unique active reference holding the exact PDF can receive the note if the original reference and its retained duplicate lack the file. Repeat saves keep the existing note and any edits.",
    z.strictObject({jobId: uuid, findingIndex: z.number().int().min(0).max(63),
      evidenceIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), idempotencyKey}),
    ({jobId, idempotencyKey: key, ...body}, call) => call("/jobs/" + jobId + "/annotations", {method: "POST", key, body}), {write: true});
  tool("start_research", "Queue research on pinned PDFs, analyse indexed PDFs selected by sourceSearch, or discover works from a question. Poll get_research_job. Model jobs can send selected text to the configured provider.",
    z.strictObject({mode: z.enum(["extract", "find", "parse", "summarise", "analyse", "discover"]),
      question: question.optional(), sources: z.array(pdfSource).min(1).max(8).optional(),
      resolveMovedSources: z.boolean().optional().describe("For explicitly selected PDFs, follow a retained reference or unique active copy of the exact SHA-256."),
      sourceSearch: z.strictObject({query: z.string().trim().min(1).max(300).describe("Terms to match in indexed library PDFs."),
        collection: uuid.optional(), tag: z.string().trim().min(1).max(150).optional(), limit: z.number().int().min(1).max(8).optional()}).optional(),
      idempotencyKey})
      .refine(input => input.sourceSearch ? input.mode === "analyse" && input.question && !input.sources && input.resolveMovedSources === undefined
        : input.mode === "discover" ? input.question && !input.sources && input.resolveMovedSources === undefined : input.sources,
      "Use a question with discover or indexed analysis. Other PDF jobs require pinned sources."),
    async ({idempotencyKey: key, ...body}, call) => researchOverview(await call("/jobs", {method: "POST", body, key})),
    {write: true, external: true});
  tool("cancel_research_job", "Cancel a queued or running research job. Supply an idempotency key and reuse it after an interrupted request to leave newer attempts intact.",
    z.strictObject({id: uuid, idempotencyKey: idempotencyKey.optional()}),
    async ({id, idempotencyKey: key}, call) => researchOverview(await call("/jobs/" + id, {method: "DELETE", key})),
    {write: true, destructive: true, idempotent: false});
  tool("retry_research_job", "Requeue a failed or cancelled job using its original pinned inputs. Supply an idempotency key and reuse it after an interrupted request to avoid starting another attempt.",
    z.strictObject({id: uuid, idempotencyKey: idempotencyKey.optional()}),
    async ({id, idempotencyKey: key}, call) => researchOverview(await call("/jobs/" + id + "/retry", {method: "POST", key})),
    {write: true, external: true, idempotent: false});
  tool("approve_metadata", "Apply selected, evidence-backed findings from a completed parse job after reviewing them against the reference.",
    z.strictObject({id: uuid, baseRevision: revision, jobId: uuid,
      findings: z.array(z.number().int().min(0).max(63)).min(1).max(64), idempotencyKey}),
    ({id, idempotencyKey: key, ...body}, call) => call("/items/" + id + "/metadata-approval", {method: "POST", body, key}),
    {write: true, destructive: true});
  return server;
}
