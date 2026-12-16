import {discoveryCatalog} from "./discovery.mjs";
import {offerDiscoveryResults, readDiscoveryOffer} from "./discovery-evidence.mjs";
import {pmcProvider, pmcSelection} from "./pmc.mjs";
import {arxivOffer, arxivProvider, arxivSelection, arxivVersion} from "./arxiv.mjs";
import {arxivReference} from "../citations/arxiv-identifier.mjs";
import {normalizedDoi} from "./identifiers.mjs";
import {zoteroTranslator} from "./zotero-translation.mjs";
import {authenticateBearer, libraryContext} from "./context.mjs";
import {tokenDigest} from "./members.mjs";
import {startWorker} from "./worker.mjs";
import {researchProvider} from "./research.mjs";
import {ocrSettings, pdfLimits} from "./extract.mjs";
import {researchModes} from "./jobs.mjs";
import {staticAsset} from "./assets.mjs";
import {sendBlob} from "./blob-response.mjs";
import {exportReferencePackage, importReferencePackage} from "./reference-package.mjs";
import {attachmentDigest, blobUploadLimit} from "./blobs.mjs";
import {attachmentPdfLimit, capturePdfLimit, pdfUploadBody, pdfUploadName, storedPdfHeader} from "./capture-pdf.mjs";
import {homedir} from "node:os";
import {once} from "node:events";
import {join} from "node:path";
import {assembleOccurrences, documentSources, readDocumentMarkers, relinkOccurrences, splitDocument} from "../citations/document.mjs";
import {catalog, render} from "../citations/render.mjs";
import {serveEvents} from "./events.mjs";
import {maxChangeWaitSeconds} from "./changes.mjs";
import {noteWaitOptions, serveNotes} from "./notes.mjs";
import http from "node:http";
import {pathToFileURL} from "node:url";
import {ApiError, openLibrary, uuid} from "./library.mjs";
import {databaseUnavailable} from "./database.mjs";
import {buildRevisionHeader, installedBuildRevision, isBuildRevision} from "./build-revision.mjs";
import {encodeTransfer, decodeTransfer} from "../citations/manifest.mjs";
import {bibliographyBatchBytes} from "../citations/bibliography.mjs";
import {exportBibliography, parseBibliography} from "./bibliography-interchange.mjs";
import {institutionalAccess, oidcSettings} from "./oidc.mjs";
import {allowedResearchProvider, configuredDailyRequests, requireExternalDiscovery} from "./research-controls.mjs";
import {startWebhookWorker, webhookQueue, webhookTargets} from "./webhooks.mjs";
import {readBody, readBytes} from "./http-body.mjs";
import {httpErrorIdHeader, reportHttpError} from "./http-errors.mjs";
import {gatewayMetrics, metricsServer, metricsSettings} from "./metrics.mjs";
import {uploadAdmission, uploadAdmissionSettings} from "./upload-admission.mjs";
import {liveAdmission, liveAdmissionSettings} from "./live-admission.mjs";
import {mcpGateway, mcpOrigin} from "../agents/http.mjs";

const serverBuildRevision = installedBuildRevision();

export function api(library, libraryId, token, blobRoot = process.env.METIS_BLOB_ROOT ?? join(homedir(), ".metis", "blobs"),
  provider = researchProvider(), discover = discoveryCatalog({crossrefSlot: library.crossrefRequestSlot}), desktopWorkspace, metrics, admission,
  live = liveAdmission(liveAdmissionSettings())) {
  if (typeof token !== "string" || token.length < 32) throw new Error("Configure a token of at least 32 characters");
  const agentOrigin = mcpOrigin(process.env.METIS_MCP_ORIGIN);
  const context = libraryContext(library, libraryId, tokenDigest(token), blobRoot);
  const ocr = ocrSettings();
  const targets = webhookTargets();
  const arxiv = arxivProvider(library.arxivRequestSlot);
  const worker = process.env.METIS_AI_WORKER !== "external" ? startWorker(library.jobs, context.blobs, provider, ocr, discover) : null;
  const webhookWorker = process.env.METIS_AI_WORKER !== "external"
    ? startWebhookWorker([webhookQueue(library.webhooks, libraryId, targets)], targets) : null;
  return apiServer(scope => scope === libraryId ? context : null, {
    ready: () => library.ready(), provider, discover, arxiv,
    worker, webhookWorker, targets, ocr, desktopWorkspace, metrics, admission, live, agentOrigin
  });
}

export function apiServer(resolveLibrary, {
  ready, readyShard, provider = researchProvider(), discover = discoveryCatalog(), pmc = pmcProvider(), arxiv = null,
  translate = zoteroTranslator(), worker = null, ocr = ocrSettings(),
  region = process.env.METIS_GATEWAY_REGION, identitySettings = oidcSettings(), dailyRequests = configuredDailyRequests(),
  targets = webhookTargets(), webhookWorker = null, desktopWorkspace, metrics, admission, live,
  agentOrigin = mcpOrigin(process.env.METIS_MCP_ORIGIN), buildRevision = serverBuildRevision
}) {
  if (region && !/^[a-z][a-z0-9-]{0,79}$/.test(region)) throw new Error("Invalid METIS_GATEWAY_REGION");
  if (buildRevision !== undefined && !isBuildRevision(buildRevision)) throw new Error("Invalid server build revision");
  const gatewayHeaders = Object.entries({
    ...(region && {"x-metis-gateway-region": region}), ...(buildRevision && {[buildRevisionHeader]: buildRevision})
  });
  const upgradeHeaders = gatewayHeaders.map(([name, value]) => `${name}: ${value}`);
  const identity = institutionalAccess(identitySettings, resolveLibrary);
  const readProvider = typeof provider === "function" ? provider : () => provider;
  const admitUpload = admission?.admit ?? ((_scope, _length, _limit, upload) => upload());
  const waitAdmission = live ?? liveAdmission(liveAdmissionSettings({}, true));
  const mcp = mcpGateway(agentOrigin, () => server.address(), async (scope, token) => {
    const context = await resolveLibrary(scope);
    const actor = await context?.authenticate(token);
    return actor && {...actor, changeCursor: () => context.library.changeCursor(),
      subscribeChanges: (cursor, listener) => events.subscribe(context, scope, actor, cursor, listener),
      zoteroTranslation: Boolean(translate), pmcPdfs: Boolean(pmc), arxivPdfs: Boolean(arxiv)};
  }, live);
  let draining = false;
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    for (const [name, value] of gatewayHeaders) res.setHeader(name, value);
    if (draining) res.setHeader("connection", "close");
    try {
      const relay = desktopWorkspace?.intercept(req, res);
      if (relay) return await relay;
      const shardReadiness = readyShard && /^\/ready\/shards\/([a-z][a-z0-9-]{0,79})$/.exec(req.url);
      if (req.method === "GET" && (req.url === "/ready" || shardReadiness)) {
        const available = !draining && (shardReadiness ? await readyShard(shardReadiness[1]) : await ready().catch(() => false));
        const healthy = available && !draining;
        res.statusCode = healthy ? 200 : 503;
        res.end(JSON.stringify({ready: healthy}));
        return;
      }
      if (req.method === "GET" && await staticAsset(req.url, res)) return;
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/auth/")) {
        if (identity) return await identity.route(req, res, url, readBody);
        if (req.method === "GET" && url.pathname === "/auth/session") return res.end(JSON.stringify({enabled: false}));
        throw new ApiError(404, "Unknown sign-in route");
      }
      const [, version, libraries, scope, resource, id, ...rest] = url.pathname.split("/");
      if (version === "v1" && libraries === "libraries" && resource === "mcp" && id === undefined) {
        if (!mcp) throw new ApiError(404, "The MCP endpoint is disabled.");
        return await mcp.request(req, res, uuid(scope));
      }
      const credential = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      const sessionId = req.headers["x-metis-session"];
      if (!credential && !(identity && sessionId && !req.headers.authorization)) throw new ApiError(401, "Unauthorized");
      const context = version === "v1" && libraries === "libraries" ? await resolveLibrary(scope) : null;
      const actor = credential ? await authenticateBearer(context, identity, credential) : await identity.authenticate(req, context, sessionId);
      if (!actor) throw new ApiError(401, "Unauthorized");
      const {library, blobs} = context;
      const membership = resource === "collections" && id && rest.length === 2 && rest[0] === "items" && rest[1];
      const itemCollections = resource === "items" && id && rest.length === 1 && rest[0] === "collections";
      const itemTrash = resource === "items" && id && rest.length === 1 && rest[0] === "trash";
      const itemDuplicate = resource === "items" && id && rest.length === 1 && rest[0] === "duplicate";
      const itemMetadata = resource === "items" && id && rest.length === 1 && rest[0] === "metadata-approval";
      const itemLink = resource === "items" && id && rest.length === 1 && rest[0] === "link";
      const itemAnnotations = resource === "items" && id && rest[0] === "annotations" &&
        (rest.length === 1 || (rest.length === 2 && rest[1]));
      const retryJob = resource === "jobs" && id && rest.length === 1 && rest[0] === "retry";
      const researchNote = resource === "jobs" && id && rest.length === 1 && rest[0] === "annotations";
      const researchPages = resource === "jobs" && id && rest.length === 1 && rest[0] === "pages";
      const retryWebhook = resource === "webhooks" && id && rest.length === 1 && rest[0] === "retry";
      const appendNote = resource === "notes" && id && rest.length === 1 && rest[0] === "append";
      const noteChanges = resource === "notes" && id && rest.length === 1 && rest[0] === "changes" && req.method === "GET";
      const capturePdf = resource === "capture" && id && rest.length === 2 && rest[0] === "pdf" && rest[1] && req.method === "PUT";
      const itemPdf = resource === "items" && id && rest.length === 2 && rest[0] === "pdf" && rest[1] && req.method === "PUT";
      const importPdf = resource === "pdf-imports" && id && rest.length === 1 && rest[0] && req.method === "PUT";
      const blobReuse = resource === "blobs" && id && rest.length === 1 && rest[0] === "reuse" && req.method === "POST";
      const pmcPdfs = resource === "items" && id && rest.length === 1 && rest[0] === "pmc-pdfs" && ["GET", "POST"].includes(req.method);
      const arxivPdf = resource === "items" && id && rest.length === 1 && rest[0] === "arxiv-pdf" && ["GET", "POST"].includes(req.method);
      const itemPackage = resource === "items" && id && rest.length === 1 && rest[0] === "package" && req.method === "GET";
      const bibliographyFormat = resource === "bibliography" && ["parse", "export"].includes(id) && rest.length === 1;
      if (rest.length && !membership && !itemCollections && !itemTrash && !itemDuplicate &&
          !itemMetadata && !itemLink && !itemAnnotations && !retryJob && !researchNote && !researchPages && !retryWebhook && !appendNote && !capturePdf && !itemPdf &&
          !importPdf && !pmcPdfs && !arxivPdf && !itemPackage && !bibliographyFormat && !blobReuse && !noteChanges) {
        throw new ApiError(404, "Unknown route");
      }
      const method = req.method;
      const translateCapture = resource === "capture" && id === "translate" && !rest.length && method === "POST";
      const writeReceipt = resource === "receipts" && id && !rest.length && method === "GET";
      const captureAccess = capturePdf || translateCapture || writeReceipt || (!id && ((method === "GET" && resource === "session") ||
        (method === "POST" && resource === "capture")));
      if (actor.role === "capture" && !captureAccess) {
        throw new ApiError(403, "This credential is limited to browser capture");
      }
      const writes = method === "PATCH" || method === "PUT" || method === "DELETE" || (method === "POST" && resource !== "citations");
      if (writes && actor.role === "reader") throw new ApiError(403, "This credential is read-only");
      let output;
      if (resource === "session" && !id && method === "GET") {
        output = {id: actor.id, name: actor.name, role: actor.role, ...(translate && {zoteroTranslation: true}),
          ...(pmc && {pmcPdfs: true}), ...(arxiv && {arxivPdfs: true}), ...(mcp && {mcpEndpoint: mcp.endpoint(scope)})};
      } else if (resource === "capture" && !id && method === "POST") {
        output = await library.capture(req.headers["idempotency-key"], await readBody(req), actor);
        res.statusCode = output.created ? 201 : 200;
      } else if (resource === "zotero-links" && !id && method === "GET") {
        const values = url.searchParams.getAll("url");
        if (values.length !== 1) throw new ApiError(400, "Supply one Zotero link");
        output = await library.zoteroLink(values[0]);
      } else if (itemLink && method === "GET") {
        const {searchParams} = url;
        const keys = ["doi", "isbn", "urlDigest", "type"];
        if (keys.some(key => searchParams.getAll(key).length > 1)) throw new ApiError(400, "Supply each link identifier once");
        output = await library.resolveReferenceLink(id, searchParams.get("attachment"), searchParams.get("annotation"),
          Object.fromEntries(keys.map(key => [key, searchParams.get(key)])));
      } else if (itemPackage) {
        const {searchParams} = url;
        for (const option of ["annotations", "archivedPdfs"]) {
          const values = searchParams.getAll(option);
          if (values.length > 1 || values.some(value => !["true", "false"].includes(value))) {
            throw new ApiError(400, `Expected the ${option} option to be true or false`);
          }
        }
        await exportReferencePackage(library, blobs, id, res, {includeAnnotations: searchParams.get("annotations") === "true",
          includeArchivedPdfs: searchParams.get("archivedPdfs") === "true"});
        return;
      } else if (resource === "reference-packages" && !id && method === "POST") {
        output = await importReferencePackage({scope, library, blobs, req, actor, key: uuid(req.headers["idempotency-key"]), admitUpload});
        worker?.wake();
        res.statusCode = output.status === "imported" ? 201 : 200;
      } else if (translateCapture) {
        if (!translate) throw new ApiError(503, "Zotero translation is disabled for this installation");
        output = await translate((await readBody(req)).url);
      } else if (capturePdf || itemPdf || importPdf) {
        const requestId = uuid(req.headers["idempotency-key"]);
        const sha256 = attachmentDigest(rest[importPdf ? 0 : 1]);
        const name = pdfUploadName(req.headers["x-metis-filename"], importPdf ? "Untitled PDF" : itemPdf ? "Attachment" : undefined);
        const referenceId = capturePdf ? await library.checkCapture(id, actor) : uuid(id);
        const attach = importPdf ? library.importPdf : capturePdf ? library.attachCapturedPdf : library.attachPdf;
        const limit = capturePdf ? capturePdfLimit : attachmentPdfLimit;
        const body = pdfUploadBody(req, limit);
        await admitUpload(scope, req.headers["content-length"], limit, maxBytes =>
          blobs.put(sha256, body, async (publish, size) => {
            output = await attach(id, requestId, {sha256, name, size}, actor, publish);
          }, maxBytes));
        // The capture response keeps the ID the connector already saved.
        if (capturePdf && output.id !== referenceId) output = {...output, id: referenceId, attachmentItem: output.id};
        worker?.wake();
        res.statusCode = output.attached ? 201 : 200;
      } else if (pmcPdfs) {
        if (!pmc) throw new ApiError(503, "PubMed Central PDF import is disabled for this installation");
        const requestId = method === "POST" ? uuid(req.headers["idempotency-key"]) : null;
        const selection = requestId && pmcSelection(await readBody(req, 4000));
        output = requestId && await library.priorPmcPdf(id, requestId, selection);
        if (!output) {
          requireExternalDiscovery((await library.jobs.controls.read(dailyRequests)).policy);
          const record = await library.get(id);
          if (record.trashed) throw new ApiError(409, "Restore this reference from Trash before looking up PDFs");
          const doi = normalizedDoi(record.data.DOI);
          if (!doi) throw new ApiError(422, "Save a valid DOI on this reference before looking up PDFs");
          if (selection && selection.doi !== doi) throw new ApiError(409, "The reference DOI changed. Look up PubMed Central versions again.");
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once("close", cancel);
          try {
            if (method === "GET") output = await pmc.lookup(doi, controller.signal);
            else {
              await admitUpload(scope, undefined, attachmentPdfLimit, async maxBytes => {
                const {source, name, body} = await pmc.download(selection, controller.signal, maxBytes);
                await blobs.put(undefined, body, async (publish, size, sha256) => {
                  output = await library.attachPmcPdf(id, requestId, selection,
                    {sha256, name, size, pmc: {...source, doi}}, actor, publish);
                }, maxBytes);
              });
              worker?.wake();
            }
          } finally {
            res.off("close", cancel);
            cancel();
          }
        }
        if (output.attached) res.statusCode = 201;
      } else if (arxivPdf) {
        if (!arxiv) throw new ApiError(503, "arXiv PDF import is disabled for this installation");
        const requestId = method === "POST" ? uuid(req.headers["idempotency-key"]) : null;
        const selection = requestId && arxivSelection(scope, id, (await readBody(req, 4000))?.offer, context.signArxivOffer);
        output = requestId && await library.priorArxivPdf(id, requestId, selection);
        if (!output) {
          requireExternalDiscovery((await library.jobs.controls.read(dailyRequests)).policy);
          const record = await library.get(id);
          if (record.trashed) throw new ApiError(409, "Restore this reference from Trash before looking up PDFs");
          const reference = arxivReference(record.data);
          if (!reference) throw new ApiError(422, "Save a valid arXiv URL or DOI on this reference before looking up PDFs");
          if (selection && (selection.id !== reference.id || selection.expires <= Date.now())) {
            throw new ApiError(409, "Look up the arXiv PDF again to get a current offer for this reference");
          }
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once("close", cancel);
          if (res.destroyed) cancel();
          try {
            if (method === "GET") {
              const version = arxivVersion(url.searchParams.get("version")) ?? reference.version;
              const source = await arxiv.lookup(reference.id, version, controller.signal);
              output = {...source, ...(source.licenseUrl && {offer: arxivOffer(scope, id, source, context.signArxivOffer)})};
            } else {
              await admitUpload(scope, undefined, attachmentPdfLimit, maxBytes =>
                arxiv.download(selection, controller.signal, maxBytes, (name, body) =>
                  blobs.put(undefined, body, async (publish, size, sha256) => {
                    const {versionedId, license, licenseUrl, articleUrl} = selection;
                    output = await library.attachArxivPdf(id, requestId, selection,
                      {sha256, name, size, arxivVersions: [{versionedId, license, licenseUrl, articleUrl}]}, actor, publish);
                  }, maxBytes)));
              worker?.wake();
            }
          } finally {
            res.off("close", cancel);
            cancel();
          }
        }
        if (output.attached) res.statusCode = 201;
      } else if (resource === "discovery" && !id && method === "GET") {
        if (!discover) throw new ApiError(503, "External discovery is disabled for this installation");
        const beforeRequest = async () => requireExternalDiscovery((await library.jobs.controls.read(dailyRequests)).policy);
        await beforeRequest();
        const controller = new AbortController();
        res.once("close", () => controller.abort());
        output = offerDiscoveryResults(await discover(url.searchParams, {signal: controller.signal, beforeRequest}), scope, context.signDiscoveryOffer);
      } else if (resource === "discovery" && id === "save" && method === "POST") {
        const candidate = readDiscoveryOffer(await readBody(req), scope, context.signDiscoveryOffer);
        output = await library.saveDiscovery(req.headers["idempotency-key"], candidate, actor);
        res.statusCode = output.created ? 201 : 200;
      } else if (appendNote && method === "POST") {
        const {text} = await readBody(req, 400_000);
        output = await library.appendNote(id, req.headers["idempotency-key"], text, actor);
        notes.changed(scope, id, context.shard);
      } else if (noteChanges) {
        const frame = await notes.follow(context, scope, id, actor, res, noteWaitOptions(url.searchParams));
        if (!res.destroyed) {
          if (!frame) res.statusCode = 204;
          res.end(frame ?? undefined);
        }
        return;
      } else if (resource === "notes" && id && !rest.length && method === "GET") {
        output = await library.note(id);
      } else if (resource === "notes" && id && !rest.length && method === "PUT") {
        const {update} = await readBody(req, 350_000);
        if (typeof update !== "string" || !update.length) throw new ApiError(400, "Expected a base64 note update");
        const bytes = Buffer.from(update, "base64");
        if (bytes.toString("base64") !== update) throw new ApiError(400, "Expected a base64 note update");
        output = {revision: await notes.mergeUpdate(context, scope, id, bytes, actor)};
      } else if (resource === "members") {
        if (actor.role !== "owner") throw new ApiError(403, "Membership management requires the installation owner");
        if (!id && method === "GET") output = {members: await library.members.list()};
        else if (!id && method === "POST") {
          output = await library.members.issue(await readBody(req), identity?.issuer);
          res.statusCode = 201;
        } else if (id && method === "DELETE") output = await library.members.revoke(id);
        else throw new ApiError(404, "Unknown route");
      } else if (resource === "research" && id === "capabilities" && req.method === "GET") {
        const {policy, usage} = await library.jobs.controls.read(dailyRequests);
        const provider = readProvider();
        const enabled = allowedResearchProvider(provider, policy);
        const externalDiscovery = Boolean(discover && policy.externalDiscovery);
        output = {enabled, model: enabled ? provider.model : null, externalDiscovery, usage,
          ...(pmc && {pmcPdfs: policy.externalDiscovery}), ...(arxiv && {arxivPdfs: policy.externalDiscovery}),
          modes: enabled ? researchModes.filter(mode => mode !== "discover" || externalDiscovery) : ["extract"],
          ocr: {languages: ocr.languages, ...pdfLimits}};
      } else if (resource === "research" && id === "policy" && method === "GET") {
        output = await library.jobs.controls.read(dailyRequests);
      } else if (resource === "research" && id === "policy" && method === "PUT") {
        if (actor.role !== "owner") throw new ApiError(403, "Research policy management requires the installation owner");
        output = await library.jobs.controls.set(req.headers["idempotency-key"], await readBody(req), actor);
      } else if (resource === "webhooks" && !id && method === "GET") {
        output = await library.webhooks.list(actor, targets);
      } else if (resource === "webhooks" && id && !rest.length && method === "PUT") {
        output = await library.webhooks.configure(id, req.headers["idempotency-key"], actor, targets, await readBody(req));
        webhookWorker?.wake();
      } else if (retryWebhook && method === "POST") {
        output = await library.webhooks.retry(id, req.headers["idempotency-key"], actor, targets);
        webhookWorker?.wake();
      } else if (resource === "jobs" && !id && method === "GET") {
        output = await library.jobs.list(url.searchParams.get("after"));
      } else if (resource === "jobs" && !id && req.method === "POST") {
        const input = await readBody(req);
        output = await library.jobs.submit(req.headers["idempotency-key"], input, actor, {provider: readProvider(), discover, dailyRequests});
        worker?.wake();
        res.statusCode = 202;
      } else if (resource === "jobs" && id && !rest.length && req.method === "GET") {
        const includePageText = url.searchParams.get("includePageText");
        if (includePageText !== null && !["true", "false"].includes(includePageText)) throw new ApiError(400, "Expected includePageText to be true or false");
        output = await library.jobs.job(id, {includePageText: includePageText !== "false"});
        if (output.state === "succeeded" && output.input.mode === "discover" && output.result) {
          output = {...output, result: offerDiscoveryResults(output.result, scope, context.signDiscoveryOffer)};
        }
        const savedEvidence = await library.annotations.researchEvidenceNotes(output);
        if (savedEvidence.length) output.savedEvidence = savedEvidence;
      } else if (researchPages && method === "GET") {
        output = await library.jobs.pages(id, {sourceIndex: url.searchParams.get("sourceIndex"),
          after: url.searchParams.get("after"), limit: url.searchParams.get("limit")});
      } else if (resource === "jobs" && id && !rest.length && req.method === "DELETE") {
        output = await library.jobs.cancel(id, actor, req.headers["idempotency-key"]);
      } else if (researchNote && method === "POST") {
        const selection = await readBody(req, 4096);
        output = await library.annotations.saveResearchEvidence(await library.jobs.job(id),
          req.headers["idempotency-key"], selection, actor, blobs.describe);
      } else if (resource === "jobs" && id && rest[0] === "retry" && req.method === "POST") {
        output = await library.jobs.retry(id, actor, {provider: readProvider(), discover, dailyRequests}, req.headers["idempotency-key"]);
        worker?.wake();
      } else if (resource === "search" && !id && method === "GET") {
        output = await library.searchPdfs(url.searchParams.get("q") ?? "", {after: url.searchParams.get("after"),
          collection: url.searchParams.get("collection"), tag: url.searchParams.get("tag")});
      } else if (resource === "search" && id === "index" && method === "POST") {
        output = await library.queuePdfBackfill(url.searchParams.get("after"), actor);
        worker?.wake();
        res.statusCode = 202;
      } else if (blobReuse) {
        const digest = attachmentDigest(id);
        const {size} = await readBody(req, 1024);
        if (!Number.isSafeInteger(size) || size < 0) throw new ApiError(400, "Expected an attachment size in bytes");
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once("close", cancel);
        try {
          // Verification uses an upload slot but has no staging body.
          output = await admitUpload(scope, 0, blobUploadLimit, async () => {
            const state = await blobs.replicationStatus(digest, {size, signal: controller.signal});
            controller.signal.throwIfAborted();
            if (state.hasQuorum) await library.publishBlob(actor, () => state, digest);
            return {digest, size, reused: state.hasQuorum};
          });
        } finally { res.off("close", cancel); }
      } else if (resource === "blobs" && id && req.method === "PUT") {
        const sha256 = attachmentDigest(id);
        if (Number(req.headers["content-length"]) > blobUploadLimit) {
          throw new ApiError(413, "Attachment exceeds 512 MiB", {maxBytes: blobUploadLimit});
        }
        output = await admitUpload(scope, req.headers["content-length"], blobUploadLimit, maxBytes =>
          blobs.put(sha256, req.iterator({destroyOnReturn: false}), publish => library.publishBlob(actor, publish, sha256), maxBytes));
      } else if (resource === "blobs" && id && (method === "GET" || method === "HEAD")) {
        await sendBlob(blobs, id, req, res);
        return;
      } else if (membership && (method === "PUT" || method === "DELETE")) {
        output = await library.collections.membership(id, rest[1], req.headers["idempotency-key"], method === "PUT", actor);
      } else if (resource === "collections" && !rest.length) {
        const requestId = req.headers["idempotency-key"];
        if (!id && method === "GET") output = await library.collections.list(url.searchParams.get("after"));
        else if (id && method === "PUT") output = await library.collections.put(id, requestId, await readBody(req), actor);
        else if (id && method === "DELETE") output = await library.collections.remove(id, requestId, await readBody(req), actor);
        else throw new ApiError(404, "Unknown route");
      } else if (resource === "tags" && !id && method === "GET") {
        output = await library.tags(url.searchParams.get("after"));
      } else if (itemAnnotations && rest.length === 1 && method === "GET") {
        const page = url.searchParams.get("page");
        output = await library.annotations.list(id, {attachment: url.searchParams.get("attachment"),
          page: page === null ? null : Number(page), after: url.searchParams.get("after"), focus: url.searchParams.get("focus")});
      } else if (itemAnnotations && rest[1] === "zotero" && method === "POST") {
        output = await library.annotations.importZotero(id, req.headers["idempotency-key"], actor, digest => storedPdfHeader(blobs, digest));
      } else if (itemAnnotations && rest.length === 2 && (method === "PUT" || method === "DELETE")) {
        const input = await readBody(req);
        output = await library.annotations.write(id, rest[1], req.headers["idempotency-key"], input, actor, {
          remove: method === "DELETE", ensureFile: blobs.describe
        });
      } else if (itemCollections && method === "GET") {
        await library.get(id);
        output = {collections: await library.collections.forItem(id)};
      } else if (itemTrash && method === "PUT") {
        output = await library.setTrash(id, req.headers["idempotency-key"], await readBody(req), actor);
      } else if (itemDuplicate && method === "PUT") {
        output = await library.markDuplicate(id, req.headers["idempotency-key"], await readBody(req), actor);
      } else if (resource === "duplicates" && method === "GET") {
        const kind = url.searchParams.get("kind") ?? "doi", after = url.searchParams.get("after");
        output = id ? await library.duplicates.members(kind, id, after) : await library.duplicates.list(kind, after);
      } else if (itemMetadata && method === "POST") {
        output = await library.approveMetadata(id, req.headers["idempotency-key"], await readBody(req), actor);
      } else if (resource === "bibliography" && !id && method === "GET") {
        output = await library.bibliography(url.searchParams.get("after"));
      } else if (bibliographyFormat && id === "parse" && method === "POST") {
        output = await parseBibliography(rest[0], req, res, readBytes);
        if (res.destroyed) return;
      } else if (bibliographyFormat && id === "export" && method === "GET") {
        await exportBibliography(rest[0], library, res);
        return;
      } else if (resource === "bibliography" && id === "import" && method === "POST") {
        const {items} = await readBody(req, bibliographyBatchBytes);
        output = await library.importBibliography(items, req.headers["idempotency-key"], actor);
      } else if (resource === "items" && !id && req.method === "GET") {
        output = await library.list(url.searchParams.get("after"), url.searchParams.get("q") ?? "", {
          collection: url.searchParams.get("collection"), tag: url.searchParams.get("tag"),
          mode: url.searchParams.get("mode") ?? "title", view: url.searchParams.get("view") ?? "active"
        });
      } else if (resource === "items" && id && !rest.length && req.method === "GET") output = await library.get(id);
      else if (resource === "items" && id && !rest.length && req.method === "PUT") {
        const body = await readBody(req);
        output = await library.put(id, req.headers["idempotency-key"], body.baseRevision, body.data, actor);
      } else if (resource === "items" && id && !rest.length && method === "PATCH") {
        const body = await readBody(req);
        output = await library.patch(id, req.headers["idempotency-key"], body.baseRevision, body.fields, actor, body.removeFields);
      } else if (resource === "audit" && !id && method === "GET") {
        if (actor.role !== "owner") throw new ApiError(403, "Edit history requires the installation owner");
        output = {changes: await library.changes(url.searchParams.get("after") ?? "0", true)};
      } else if (resource === "changes" && !id && req.method === "GET") {
        const after = url.searchParams.get("after") ?? "0";
        const checkpoints = url.searchParams.getAll("through");
        if (checkpoints.length > 1) throw new ApiError(400, "Supply the change checkpoint once");
        const waits = url.searchParams.getAll("wait");
        const waitSeconds = Number(waits[0]);
        if (waits.length && (waits.length !== 1 || !/^\d{1,2}$/.test(waits[0]) || waitSeconds < 1 || waitSeconds > maxChangeWaitSeconds)) {
          throw new ApiError(400, `Supply one change wait between 1 and ${maxChangeWaitSeconds} seconds`);
        }
        if (checkpoints.length && waits.length) throw new ApiError(400, "Choose a fixed change checkpoint or a wait");
        output = checkpoints.length ? await library.changeWindow(after, checkpoints[0]) : {changes: await library.changes(after)};
        if (waits.length && !output.changes.length) {
          if (res.destroyed) return;
          if (draining) throw new ApiError(503, "The change feed is temporarily unavailable", {retryAfter: 1});
          const slot = waitAdmission.reserveChangeWait(res);
          if (!slot.accept(scope)) throw new ApiError(429, "Library live connections are busy", {retryAfter: 1, capacity: "library"});
          output = {changes: await events.wait(context, scope, actor, after, res, waitSeconds)};
          if (res.destroyed) return;
        }
      } else if (resource === "changes" && id === "head" && method === "GET") {
        output = {cursor: await library.changeCursor()};
      } else if (writeReceipt) {
        output = await library.receipt(id, actor);
      } else if (resource === "citations" && id === "export" && req.method === "POST") {
        const body = await readBody(req);
        if (!Array.isArray(body.clusters) || body.clusters.length > 1000 ||
            body.clusters.some(cluster => !Array.isArray(cluster?.references))) throw new ApiError(400, "Invalid clusters");
        const ids = new Set(body.clusters.flatMap(cluster => cluster.references.map(ref => ref?.id)));
        if (ids.size > 1000) throw new ApiError(400, "Too many sources");
        const items = [];
        for (const itemId of ids) items.push((await library.get(itemId)).data);
        try { output = {marker: encodeTransfer({...body, items})}; }
        catch (error) { throw new ApiError(422, error.message); }
      } else if (resource === "citations" && id === "styles" && req.method === "GET") {
        output = catalog();
      } else if (resource === "citations" && id === "render" && req.method === "POST") {
        const {marker} = await readBody(req);
        try { output = render(decodeTransfer(marker)); }
        catch { throw new ApiError(422, "Invalid transfer or unavailable citation style"); }
      } else if (resource === "citations" && ["refresh", "relink"].includes(id) && method === "POST") {
        const {markers} = await readBody(req);
        let docs, sources;
        try {
          docs = readDocumentMarkers(markers);
          if (id === "relink") sources = documentSources(docs);
        } catch (error) { throw new ApiError(422, error.message); }
        const links = sources && await library.citationLinks(sources);
        try {
          const result = links ? relinkOccurrences(docs, links) : assembleOccurrences(docs);
          const {manifest, repaired} = result;
          const {citations, bibliography} = render(manifest);
          const transfers = splitDocument(manifest);
          output = {occurrences: citations.map((entry, index) => ({...entry, marker: transfers[index]})),
            bibliography, repaired, ...(links && {sources: result.sources})};
        } catch (error) { throw new ApiError(422, error.message); }
      } else if (resource === "citations" && id === "decode" && req.method === "POST") {
        const {marker} = await readBody(req);
        try { output = decodeTransfer(marker); }
        catch { throw new ApiError(422, "Invalid citation transfer"); }
      } else throw new ApiError(404, "Unknown route");
      res.end(JSON.stringify(output));
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const known = error instanceof ApiError;
      const details = known ? error.details : undefined;
      const storageOutage = !known && databaseUnavailable(error);
      res.statusCode = known ? error.status : storageOutage ? 503 : 500;
      if (res.statusCode === 500) res.setHeader(httpErrorIdHeader, reportHttpError(req, error, region));
      if (storageOutage || res.statusCode === 503 && details?.retryAfter) {
        res.setHeader("retry-after", String(details?.retryAfter ?? 1));
      }
      const message = known ? error.message
        : storageOutage ? "Library database is temporarily unavailable" : "Internal service error";
      if (res.statusCode === 429 && details?.retryAfter) {
        res.setHeader("retry-after", String(details.retryAfter));
        if (details.capacity) res.setHeader("connection", "close");
      }
      if (res.statusCode === 413 && details?.maxBytes !== undefined) res.setHeader("connection", "close");
      res.end(JSON.stringify({error: message, details}));
    }
  });
  if (metrics) server.prependListener("request", metrics.request);
  const notes = serveNotes(server, resolveLibrary, identity, desktopWorkspace?.ownsUpgrade, metrics, live, waitAdmission, upgradeHeaders);
  const events = serveEvents(server, resolveLibrary, identity, metrics, live, upgradeHeaders);
  desktopWorkspace?.attach(server);
  let workersClosed;
  const closeWorkers = () => workersClosed ??= Promise.all([worker?.close(), webhookWorker?.close()]);
  server.on("close", () => { void closeWorkers(); });
  let shutdown;
  server.shutdown = () => shutdown ??= (async () => {
    draining = true;
    // A client can still request an upgrade on an established connection while the server drains.
    server.removeAllListeners("upgrade");
    server.on("upgrade", (_req, stream) => {
      stream.once("error", () => stream.destroy());
      stream.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n",
        () => stream.destroy());
    });
    events.disconnect();
    desktopWorkspace?.disconnect();
    // An admitted agent call can still need the loopback HTTP API before it replies.
    await Promise.all([notes.drain(), closeWorkers(), mcp?.close()]);
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  })();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {DATABASE_URL, METIS_LIBRARY_ID, METIS_TOKEN} = process.env;
  const settings = metricsSettings();
  const metrics = settings && gatewayMetrics();
  const hostedMode = Boolean(process.env.METIS_TOPOLOGY_FILE);
  const admission = uploadAdmission(uploadAdmissionSettings(process.env, hostedMode));
  const live = liveAdmission(liveAdmissionSettings(process.env, hostedMode));
  let server, close, pools;
  if (process.env.METIS_TOPOLOGY_FILE) {
    const {openHosted} = await import("./hosted.mjs");
    const hosted = await openHosted(process.env.METIS_TOPOLOGY_FILE);
    server = apiServer(hosted.resolveLibrary, {ready: hosted.ready, readyShard: hosted.readyShard,
      arxiv: arxivProvider(hosted.arxivRequestSlot), discover: discoveryCatalog({crossrefSlot: hosted.crossrefRequestSlot}), metrics, admission, live});
    close = hosted.close;
    pools = hosted.poolStats;
  } else {
    const library = await openLibrary(DATABASE_URL, METIS_LIBRARY_ID);
    server = api(library, METIS_LIBRARY_ID, METIS_TOKEN, undefined, undefined, undefined, undefined, metrics, admission, live);
    close = () => library.close();
    pools = library.poolStats;
  }
  const monitor = settings && metricsServer(metrics, settings, pools, admission, live);
  try {
    server.listen(Number(process.env.PORT ?? 8091), process.env.METIS_BIND ?? "127.0.0.1");
    await once(server, "listening");
    if (monitor) {
      monitor.listen(settings.port, settings.host);
      await once(monitor, "listening");
    }
  } catch (error) {
    await server.shutdown().catch(() => {});
    await close();
    throw error;
  }
  let stopping;
  const stop = () => stopping ??= Promise.all([server.shutdown(), monitor && new Promise(resolve => monitor.close(resolve))]).finally(close);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
}
