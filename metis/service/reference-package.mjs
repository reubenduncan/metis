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
import {withCheckedUpload} from "./blobs.mjs";
import {ApiError, isUuid} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";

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

export async function exportReferencePackage(library, blobs, id, res) {
  const record = await library.get(id);
  if (record.trashed) throw new ApiError(409, "Restore the reference from Trash before exporting it");
  const reference = readReference(bibliographyRecord({...record.data, id}, {forExport: true}));
  const files = new Map();
  for (const file of Array.isArray(record.data.attachments) ? record.data.attachments : []) {
    if (typeof file?.sha256 === "string" && digestPattern.test(file.sha256) && !files.has(file.sha256)) files.set(file.sha256, file);
  }
  if (files.size > fileLimit) throw new ApiError(413, "A reference package supports up to 64 managed files");
  const metadata = [], sources = [];
  let total = 0;
  for (const [digest, file] of files) {
    const source = await blobs.describe(digest);
    total += source.size;
    if (total > archiveLimit) throw new ApiError(413, "The reference files exceed the package size limit");
    metadata.push(portableFile(file, source.size));
    sources.push(source);
  }
  const manifest = Buffer.from(JSON.stringify({version: 1, reference, files: metadata}, null, 2));
  if (manifest.length > bibliographyBatchBytes || total + manifest.length > archiveLimit - zipDirectoryAllowance) {
    throw new ApiError(413, "The reference package exceeds 128 MiB");
  }
  const zip = new yazl.ZipFile(), stop = new AbortController();
  const cancel = () => stop.abort();
  res.once("close", cancel);
  const onError = error => zip.outputStream.destroy(error);
  zip.on("error", onError);
  res.setHeader("content-type", "application/zip");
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
    if (parsed?.version !== 1 || !Array.isArray(parsed.files) || parsed.files.length !== entries.size) throw invalidZip();
    const reference = readReference(parsed.reference);
    const files = new Map();
    for (const file of parsed.files) {
      const entry = entries.get(file?.sha256);
      if (!entry || files.has(file.sha256) || file.size !== entry.uncompressedSize) throw invalidZip();
      const digest = createHash("sha256");
      for await (const bytes of await zip.openReadStreamPromise(entry)) digest.update(bytes);
      if (digest.digest("hex") !== file.sha256) throw new ApiError(422, "A file in the reference package does not match its SHA-256 digest");
      files.set(file.sha256, portableFile(file, entry.uncompressedSize));
    }
    return {reference, files, zip, entries};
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
        const {reference, files, zip, entries} = await openPackage(path, budget);
        try {
          await library.referencePackageTarget(reference.id);
          for (const [sha256, file] of files) {
            await blobs.put(sha256, await zip.openReadStreamPromise(entries.get(sha256)),
              publish => library.publishBlob(actor, publish, sha256), file.size);
          }
          result = await library.importReferencePackage(key, digest, reference, [...files.values()], actor);
        } finally { zip.close(); }
      }, budget);
    } finally { await rmdir(work); }
  });
  return result;
}
