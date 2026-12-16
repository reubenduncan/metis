import {createHash} from "node:crypto";
import {mkdtemp, rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {addAbortSignal} from "node:stream";
import {pipeline} from "node:stream/promises";
import yauzl from "yauzl";
import yazl from "yazl";
import {bibliographyBatchBytes, bibliographyRecord} from "../citations/bibliography.mjs";
import {mergeArxivVersions} from "../citations/arxiv-identifier.mjs";
import {packagedAnnotations} from "./annotations.mjs";
import {withCheckedUpload} from "./blobs.mjs";
import {checkedPdfBody, hasPdfHeader, pdfHeaderBytes} from "./capture-pdf.mjs";
import {ApiError, isUuid} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";
import {managedPdfDigests} from "./pdf-search.mjs";
import {catalogueEvidence} from "./discovery-evidence.mjs";
import {packagedAliasIdentifiers} from "./reference-aliases.mjs";
import {packageZoteroLinks} from "./zotero-links.mjs";

const archiveLimit = 128 * 1024 * 1024;
const zipDirectoryAllowance = 64_000;
const fileLimit = 64;
const manifestName = "reference.json";
const digestPattern = /^[a-f0-9]{64}$/;
const filePrefix = "files/";
const mediaPattern = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function portableFile(file, size) {
  const {sha256, contentType} = file;
  const basename = typeof file.name === "string" ? file.name.split(/[\\/]/).at(-1) : "";
  const name = basename.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 250);
  const info = {sha256, size, name: name && ![".", ".."].includes(name) ? name : "Attachment",
    contentType: typeof contentType === "string" && contentType.length <= 160 && mediaPattern.test(contentType)
    ? contentType.toLowerCase() : "application/octet-stream"};
  if (file.source === "browser-capture") info.source = file.source;
  const pmc = file.pmc;
  if (file.source === "pubmed-central" && /^PMC[1-9]\d{0,11}\.[1-9]\d{0,5}$/.test(pmc?.versionedId) &&
      /^[0-9a-f]{32}$/.test(pmc.checksum) && ["CC0", "CC BY", "CC BY-SA", "CC BY-ND"].includes(pmc.license)) {
    const doi = normalizedDoi(pmc.doi);
    info.source = file.source;
    info.pmc = {versionedId: pmc.versionedId, checksum: pmc.checksum, license: pmc.license,
      manuscript: pmc.manuscript === true, retracted: pmc.retracted === true,
      articleUrl: "https://pmc.ncbi.nlm.nih.gov/articles/" + pmc.versionedId + "/", ...(doi && {doi})};
  }
  const arxivVersions = mergeArxivVersions(undefined, file.arxivVersions);
  if (arxivVersions) {
    if (file.source === "arxiv") info.source = file.source;
    info.arxivVersions = arxivVersions;
  }
  return info;
}

function readReference(input) {
  if (!isUuid(input?.id)) throw new ApiError(422, "The package has no valid reference ID");
  try { return bibliographyRecord(input); }
  catch (error) { throw new ApiError(422, "Invalid reference metadata. " + error.message); }
}

export async function exportReferencePackage(library, blobs, id, res, {includeAnnotations = false, includeArchivedPdfs = false} = {}) {
  const {data, files, pdfs, aliases, aliasIdentifiers, zoteroLinks, annotations} =
    await library.referencePackageContents(id, {includeAnnotations, includeArchivedPdfs, fileLimit});
  const reference = readReference(bibliographyRecord({...data, id}, {forExport: true}));
  const metadata = [], sources = [];
  let total = 0;
  for (const [digest, file] of files) {
    const source = await blobs.describe(digest);
    total += source.size;
    if (total > archiveLimit) throw new ApiError(413, "The reference files exceed the package size limit");
    const entry = portableFile(file, source.size);
    if (pdfs.has(digest)) entry.contentType = "application/pdf";
    metadata.push(entry);
    sources.push(source);
  }
  const evidence = catalogueEvidence(data.catalogueEvidence);
  const contents = {version: includeAnnotations ? 2 : 1, reference, files: metadata, ...(evidence && {catalogueEvidence: evidence}),
    ...(aliases.length && {referenceAliases: aliases}), ...(aliasIdentifiers.length && {referenceAliasIdentifiers: aliasIdentifiers}),
    ...(zoteroLinks.length && {zoteroLinks}), ...(includeAnnotations && {annotations})};
  const manifest = Buffer.from(JSON.stringify(contents, null, 2));
  if (manifest.length > bibliographyBatchBytes || total + manifest.length > archiveLimit - zipDirectoryAllowance) {
    throw new ApiError(413, "The reference package exceeds 128 MiB");
  }
  const zip = new yazl.ZipFile(), stop = new AbortController();
  const cancel = () => stop.abort();
  res.once("close", cancel);
  const onError = error => zip.outputStream.destroy(error);
  zip.on("error", onError);
  res.setHeader("content-type", "application/zip");
  res.setHeader("x-metis-reference-package-version", String(contents.version));
  if (includeArchivedPdfs) res.setHeader("x-metis-reference-package-archived-pdfs", "true");
  res.setHeader("content-disposition", `attachment; filename="metis-reference-${id}.zip"`);
  res.setHeader("x-content-type-options", "nosniff");
  try {
    zip.addBuffer(manifest, manifestName, {compress: false});
    for (const [index, file] of metadata.entries()) {
      zip.addReadStreamLazy(filePrefix + file.sha256, {compress: false, size: file.size}, callback => {
        Promise.resolve().then(() => {
          stop.signal.throwIfAborted();
          return sources[index].stream();
        }).then(stream => callback(null, addAbortSignal(stop.signal, stream)), callback);
      });
    }
    zip.end();
    await pipeline(zip.outputStream, res);
  } finally {
    res.off("close", cancel);
    cancel();
  }
}

function invalidZip() { return new ApiError(422, "The file is not a valid Metis reference package"); }

async function openPackage(path, budget) {
  const zip = await yauzl.openPromise(path, {autoClose: false, strictFileNames: true}).catch(() => { throw invalidZip(); });
  try {
    if (zip.entryCount > fileLimit + 2) throw invalidZip();
    const entries = new Map();
    let manifest, directory = false, total = 0;
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === manifestName && !manifest && entry.uncompressedSize <= bibliographyBatchBytes) {
        manifest = entry;
      } else if (entry.fileName === filePrefix && !directory && entry.uncompressedSize === 0) {
        directory = true;
      } else {
        const digest = entry.fileName.slice(filePrefix.length);
        if (!entry.fileName.startsWith(filePrefix) || !digestPattern.test(digest) || entries.has(digest)) throw invalidZip();
        entries.set(digest, entry);
      }
      total += entry.uncompressedSize;
      if (total > budget) throw new ApiError(413, "The unpacked reference package exceeds the upload size limit", {maxBytes: budget});
    }
    if (!manifest || entries.size > fileLimit) throw invalidZip();
    const chunks = [];
    for await (const bytes of await zip.openReadStreamPromise(manifest)) chunks.push(bytes);
    const parsed = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(Buffer.concat(chunks)));
    if (![1, 2].includes(parsed?.version) || !Array.isArray(parsed.files) || parsed.files.length !== entries.size) throw invalidZip();
    const reference = readReference(parsed.reference);
    const aliases = parsed.referenceAliases === undefined ? [] : parsed.referenceAliases;
    if (!Array.isArray(aliases) || aliases.some(id => !isUuid(id) || id === reference.id) || new Set(aliases).size !== aliases.length) {
      throw new ApiError(422, "The package contains invalid reference aliases");
    }
    const aliasIdentifiers = packagedAliasIdentifiers(parsed.referenceAliasIdentifiers, aliases);
    const evidence = catalogueEvidence(parsed.catalogueEvidence);
    if (evidence) reference.catalogueEvidence = evidence;
    const files = new Map();
    for (const file of parsed.files) {
      const entry = entries.get(file?.sha256);
      if (!entry || files.has(file.sha256) || file.size !== entry.uncompressedSize) throw invalidZip();
      files.set(file.sha256, portableFile(file, entry.uncompressedSize));
    }
    const pdfs = managedPdfDigests({attachments: [...files.values()]});
    const annotations = parsed.version === 2 ? packagedAnnotations(parsed.annotations, pdfs) : undefined;
    const zoteroLinks = packageZoteroLinks(parsed.zoteroLinks, pdfs, annotations);
    const annotated = new Set(annotations?.map(mark => mark.attachment));
    const verifiedPdfs = new Set();
    for (const [sha256, file] of files) {
      const entry = entries.get(sha256);
      const raw = await zip.openReadStreamPromise(entry);
      const hasAnnotations = annotated.has(sha256);
      const stream = hasAnnotations ? checkedPdfBody(raw, file.size, file.size) : raw;
      const prefix = !hasAnnotations && pdfs.has(sha256) ? Buffer.alloc(Math.min(pdfHeaderBytes, file.size)) : null;
      let copied = 0;
      const digest = createHash("sha256");
      for await (const bytes of stream) {
        digest.update(bytes);
        if (prefix && copied < prefix.length) copied += bytes.copy(prefix, copied, 0, prefix.length - copied);
      }
      if (digest.digest("hex") !== sha256) throw new ApiError(422, "A file in the reference package does not match its SHA-256 digest");
      if (hasAnnotations || (prefix && hasPdfHeader(prefix.subarray(0, copied)))) {
        file.contentType = "application/pdf";
        verifiedPdfs.add(sha256);
      }
    }
    return {reference, files, annotations, aliases, aliasIdentifiers, verifiedPdfs, zip, entries,
      zoteroLinks: zoteroLinks.filter(link => !link.attachment || verifiedPdfs.has(link.attachment))};
  } catch (error) {
    zip.close();
    throw error instanceof ApiError ? error : invalidZip();
  }
}

export async function importReferencePackage({scope, library, blobs, req, actor, key, admitUpload}) {
  if (!req.headers["content-type"]?.split(";", 1)[0].match(/^application\/(zip|octet-stream)$/i)) {
    throw new ApiError(415, "Send the reference package as an application/zip body");
  }
  let result;
  await admitUpload(scope, undefined, 2 * archiveLimit, async (reserved = 2 * archiveLimit) => {
    const budget = Math.floor(reserved / 2);
    if (Number(req.headers["content-length"]) > budget) throw new ApiError(413, "The reference package exceeds the upload size limit", {maxBytes: budget});
    const work = await mkdtemp(join(tmpdir(), "metis-reference-package-"));
    try {
      await withCheckedUpload(work, undefined, req.iterator({destroyOnReturn: false}), async (path, _size, digest) => {
        result = await library.priorReferencePackage(key, digest);
        if (result) return;
        const {reference, files, annotations, aliases, aliasIdentifiers, verifiedPdfs, zoteroLinks, zip, entries} = await openPackage(path, budget);
        try {
          await library.referencePackageTarget(reference, aliases, annotations, verifiedPdfs);
          for (const [sha256, file] of files) {
            await blobs.put(sha256, await zip.openReadStreamPromise(entries.get(sha256)),
              publish => library.publishBlob(actor, publish, sha256), file.size);
          }
          result = await library.importReferencePackage(key, digest, reference, [...files.values()], actor,
            {annotations, aliases, aliasIdentifiers, zoteroLinks, verifiedPdfs});
        } finally { zip.close(); }
      }, budget);
    } finally { await rmdir(work); }
  });
  return result;
}
