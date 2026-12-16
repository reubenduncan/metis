import {createMetisClient, watchChanges} from "@metis-reference/client";

// The test runner installs the archive in a standalone consumer project.
declare const process: {env: Record<string, string>};
const {METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: library, METIS_TOKEN: token, METIS_SMOKE_ITEM: id,
  METIS_SMOKE_DIGEST: sha256, METIS_SMOKE_OWNER: owner} = process.env;
const client = createMetisClient({origin, library, token});

const {data: session} = await client.GET("/session");
if (session?.mcpEndpoint !== process.env.METIS_SMOKE_MCP) throw new Error("The typed client did not get the library MCP endpoint");
const {data: film} = await client.POST("/capture", {params: {header: {"Idempotency-Key": crypto.randomUUID()}}, body: {
  type: "motion_picture", title: "SDK film capture", URL: "https://publisher.example.org/film", medium: "Celluloid",
  director: [{given: "Akira", family: "Mori"}], "script-writer": [{literal: "Sounding Lab"}]
}});
if (!film?.created) throw new Error("The typed client could not capture specialist CSL metadata");
const {data: filmSearch} = await client.GET("/items", {params: {query: {mode: "metadata", q: "Akira Mori Celluloid"}}});
if (filmSearch?.items?.[0]?.id !== film.id) throw new Error("The typed capture lost film credits or medium");
const {data: zotero} = await client.GET("/zotero-links", {params: {query: {url: process.env.METIS_SMOKE_ZOTERO_LINK}}});
if (zotero?.reference !== id || zotero.library !== library) throw new Error("The typed client did not resolve the imported Zotero link");
const receiptFor = (idempotencyKey: string) => client.GET("/receipts/{idempotencyKey}", {params: {path: {idempotencyKey}}});
const {data: recovered} = await receiptFor(process.env.METIS_SMOKE_RECEIPT);
if (!recovered || !("id" in recovered) || recovered.id !== id || !("created" in recovered) || !recovered.created) {
  throw new Error("The typed client did not recover the capture receipt");
}
const {data: recoveredPdf} = await receiptFor(process.env.METIS_SMOKE_PDF_RECEIPT);
if (!recoveredPdf || !("sha256" in recoveredPdf) || !("attached" in recoveredPdf) ||
    recoveredPdf.id !== id || recoveredPdf.sha256 !== sha256 || !recoveredPdf.attached) {
  throw new Error("The typed client did not recover the PDF on the retained reference");
}
const {data: recoveredPackage} = await receiptFor(process.env.METIS_SMOKE_PACKAGE_RECEIPT);
if (!recoveredPackage || !("addedFiles" in recoveredPackage) || recoveredPackage.id !== id ||
    recoveredPackage.status !== "present" || recoveredPackage.addedFiles !== 0 || recoveredPackage.existingAnnotations !== 2) {
  throw new Error("The typed client did not recover the package import outcome");
}
const {data: recoveredZotero} = await receiptFor(process.env.METIS_SMOKE_ZOTERO_RECEIPT);
if (!recoveredZotero || !("kind" in recoveredZotero) || recoveredZotero.kind !== "zotero-annotations" ||
    recoveredZotero.id !== id || recoveredZotero.addedAnnotations !== 1) {
  throw new Error("The typed client did not recover the Zotero annotation import outcome");
}
const {data: head} = await client.GET("/changes/head");
if (!head?.cursor || !/^\d+$/.test(head.cursor)) throw new Error("The typed client did not get a change cursor");
const {data: replay} = await client.GET("/changes", {params: {query: {after: head.cursor, through: head.cursor}}});
if (replay?.through !== head.cursor || replay.next !== null || replay.changes.length !== 0) {
  throw new Error("The typed client did not complete a replay at the saved checkpoint");
}
const waiting = client.GET("/changes", {params: {query: {after: head.cursor, wait: 3}}});
const {data: addedDuringWait} = await client.POST("/capture", {params: {header: {"Idempotency-Key": crypto.randomUUID()}},
  body: {type: "book", title: "Live SDK receipt", URL: "https://publisher.example.org/live-sdk"}});
const {data: followed} = await waiting;
if (!addedDuringWait || !followed?.changes.some(change => change.cursor === addedDuringWait.cursor)) {
  throw new Error("The typed client did not receive the new change receipt");
}
const record = await client.GET("/items/{id}", {params: {path: {id}}});
if (record.data?.data?.publisher !== "Verified publisher") throw new Error("The typed client did not see the Python edit");
if (record.data.data.catalogueEvidence?.sources[0]?.provider !== "Crossref") {
  throw new Error("The typed client did not see the catalogue evidence saved by the CLI");
}
const {data: policy} = await client.GET("/research/policy");
if (policy?.policy.inference !== "local" || policy.usage.remaining !== 0) throw new Error("The typed client did not see the CLI research policy");
const {response: unavailable} = await client.POST("/jobs", {params: {header: {"Idempotency-Key": crypto.randomUUID()}},
  body: {mode: "analyse", question: "What do the indexed PDFs say?", sourceSearch: {query: "evidence", limit: 2}}});
if (unavailable.status !== 503) throw new Error("The indexed analysis request did not reach the provider check");
const extractionPath = {id: process.env.METIS_SMOKE_EXTRACT_JOB};
const {data: extraction} = await client.GET("/jobs/{id}", {params: {path: extractionPath, query: {includePageText: false}}});
const controlParams = {path: extractionPath, header: {"Idempotency-Key": crypto.randomUUID()}};
const {data: controlled} = await client.POST("/jobs/{id}/retry", {params: controlParams});
if (controlled?.state !== "succeeded") throw new Error("The typed client did not send a keyed research retry");
const {response: conflictingControl} = await client.DELETE("/jobs/{id}", {params: controlParams});
if (conflictingControl.status !== 409) throw new Error("The typed client did not preserve the research command key");
if (extraction?.result?.extractedSources?.[0]?.pages !== 2 || extraction.result.sources !== undefined) {
  throw new Error("The typed client did not get the compact extract summary");
}
const {data: extracted} = await client.GET("/jobs/{id}/pages", {params: {path: extractionPath, query: {after: 1}}});
if (extracted?.pages[0]?.page !== 2 || extracted.next !== null || extracted.sha256 !== sha256) {
  throw new Error("The typed client did not read the requested extraction page");
}
const {response: forbidden} = await client.GET("/webhooks");
if (forbidden.status !== 403) throw new Error("The editor could access owner webhook settings");
const {data: webhooks} = await createMetisClient({origin, library, token: owner}).GET("/webhooks");
if (webhooks?.webhooks.length !== 0) throw new Error("The typed owner webhook list did not match the unconfigured library");
const styles = (await client.GET("/citations/styles")).data;
if (!styles?.styleVersion || !styles.localeVersion) throw new Error("The API did not report citation bundle versions");
const {data: transfer} = await client.POST("/citations/export", {body: {
  version: 1, style: "apa", locale: "en-US", styleVersion: styles.styleVersion, localeVersion: styles.localeVersion,
  clusters: [{id: "survey", references: [{id, locator: "4"}]}]
}});
if (!transfer?.marker) throw new Error("The typed client did not get a portable citation marker");
const {data: rendered} = await client.POST("/citations/render", {body: transfer});
if (!rendered?.bibliography?.[0]?.includes("SDK contract reference")) throw new Error("The citation did not render the same reference");

const ris = {path: {format: "ris" as const}};
const {data: parsed} = await client.POST("/bibliography/parse/{format}", {params: ris,
  body: "TY  - BOOK\nTI  - SDK bibliography sample\nER  - \n", headers: {"Content-Type": "text/plain"}});
if (parsed?.items[0]?.title !== "SDK bibliography sample" || parsed.report.converted !== 1) {
  throw new Error("The typed client did not convert the plain-text bibliography");
}
const {data: exported} = await client.GET("/bibliography/export/{format}", {params: ris});
if (!exported?.parts.join("").includes(id)) throw new Error("The typed client did not export the reference ID");

const {data: blob} = await client.GET("/blobs/{sha256}", {params: {path: {sha256}}, parseAs: "blob"});
if (!blob) throw new Error("The typed client did not receive the attachment");
const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
if (hex !== sha256) throw new Error("The binary response digest did not match the attachment");
const uploaded = await client.PUT("/blobs/{sha256}", {params: {path: {sha256}}, body: blob,
  headers: {"Content-Type": "application/octet-stream"}});
if (uploaded.data?.digest !== sha256) throw new Error("The typed client did not upload the attachment");
const {data: reused} = await client.POST("/blobs/{sha256}/reuse", {params: {path: {sha256}}, body: {size: blob.size}});
if (!reused?.reused || reused.digest !== sha256 || reused.size !== blob.size) throw new Error("The typed client did not reuse the attachment");
const attached = await client.PUT("/items/{id}/pdf/{sha256}", {params: {path: {id, sha256},
  header: {"Idempotency-Key": crypto.randomUUID()}}, body: blob, headers: {"Content-Type": "application/pdf"}});
if (attached.data?.sha256 !== sha256 || attached.data.attached !== false) throw new Error("The typed client duplicated the attachment");
const importedId = crypto.randomUUID();
const importedPdf = await client.PUT("/pdf-imports/{id}/{sha256}", {params: {path: {id: importedId, sha256},
  header: {"Idempotency-Key": crypto.randomUUID(), "X-Metis-Filename": "TypeScript%20import.pdf"}}, body: blob,
  headers: {"Content-Type": "application/pdf"}});
if (importedPdf.response.status !== 201 || importedPdf.data?.id !== importedId || importedPdf.data.sha256 !== sha256) {
  throw new Error("The typed client did not create a reference from the PDF");
}
const importedRecord = await client.GET("/items/{id}", {params: {path: {id: importedId}}});
if (importedRecord.data?.data?.title !== "TypeScript import") throw new Error("The typed PDF import did not preserve the title");
const annotation = process.env.METIS_SMOKE_OCR_NOTE;
const {data: rediscovered} = await client.GET("/items/{id}/link", {params: {path: {id: crypto.randomUUID()}, query: {doi: "10.5100/sdk"}}});
if (rediscovered?.matchedBy !== "doi" || rediscovered.id !== id) throw new Error("The typed client did not relink by DOI");
const {data: aliased} = await client.GET("/items/{id}/link", {params: {path: {id: process.env.METIS_SMOKE_ALIAS}}});
if (aliased?.matchedBy !== "alias" || aliased.id !== id) throw new Error("The typed client did not relink a transferred UUID");
const {data: linked} = await client.GET("/items/{id}/link", {params: {path: {id}, query: {attachment: sha256, annotation}}});
if (linked?.matchedBy !== "annotation" || linked.annotation?.page !== 1) throw new Error("The typed client did not resolve the annotation");
const {data: notes} = await client.GET("/items/{id}/annotations", {params: {path: {id}, query: {attachment: sha256, page: 1, focus: annotation}}});
const evidence = notes?.focusedAnnotation?.researchEvidence;
if (JSON.stringify(evidence?.ocrRects) !== "[[10,20,80,32]]") throw new Error("The typed client did not get the scan location");
let refused = false;
try { await client.GET("/session", {baseUrl: origin + "/v1/libraries/00000000-0000-0000-0000-000000000000"}); }
catch (error) { refused = error instanceof Error && error.message.includes("configured Metis library"); }
if (!refused) throw new Error("The typed client allowed a request outside its library");

const stop = new AbortController();
const expected: string[] = JSON.parse(process.env.METIS_SMOKE_WATCHED);
const watched: string[] = [];
for await (const receipt of watchChanges({origin: process.env.METIS_SMOKE_WATCH_ORIGIN, library, token},
  {after: process.env.METIS_SMOKE_AFTER, wait: 1, signal: stop.signal})) {
  watched.push(receipt.cursor);
  if (watched.length === expected.length) stop.abort();
}
if (JSON.stringify(watched) !== JSON.stringify(expected)) throw new Error("The typed follower lost receipts while recovering");

const {data: note} = await client.GET("/notes/{id}/changes", {params: {path: {id}}});
if (note?.type !== "snapshot") throw new Error("The typed client could not read the note snapshot frame");
const {response: unchangedNote} = await client.GET("/notes/{id}/changes", {params: {path: {id}, query: {after: note.revision}}});
if (unchangedNote.status !== 204) throw new Error("The typed client did not recognize an unchanged note revision");
