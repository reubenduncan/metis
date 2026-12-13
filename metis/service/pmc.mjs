import {createHash} from "node:crypto";
import {attachmentPdfLimit, checkedPdfBody} from "./capture-pdf.mjs";
import {ApiError} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";

const converter = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/";
const bucket = "https://pmc-oa-opendata.s3.amazonaws.com/";
const versionPattern = /^(PMC[1-9]\d{0,11})\.[1-9]\d{0,5}$/;
const checksumPattern = /^[a-f0-9]{32}$/;
const licenses = new Set(["CC0", "CC BY", "CC BY-SA", "CC BY-ND"]);

export function pmcSelection(input) {
  const doi = normalizedDoi(input?.doi);
  const {versionedId, checksum} = input ?? {};
  if (!doi || typeof versionedId !== "string" || !versionPattern.test(versionedId) ||
      typeof checksum !== "string" || !checksumPattern.test(checksum)) {
    throw new ApiError(400, "Choose a DOI, versioned PubMed Central ID and PDF checksum returned by the lookup");
  }
  return {doi, versionedId, checksum};
}

function remoteFailure() { return new ApiError(502, "PubMed Central is temporarily unavailable"); }

export function pmcProvider({email = process.env.METIS_PMC_EMAIL, fetcher = fetch} = {}) {
  const contact = email?.trim();
  if (!contact) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || contact.length > 254) throw new Error("Invalid METIS_PMC_EMAIL");

  async function request(url, signal) {
    let response;
    try { response = await fetcher(url, {signal, redirect: "error"}); }
    catch { throw remoteFailure(); }
    if (response.ok && response.body) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    throw remoteFailure();
  }

  async function json(url, signal) {
    const response = await request(url, signal);
    if (!response) return null;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 500_000) throw new Error("Oversized metadata response");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks));
    } catch { throw remoteFailure(); }
  }

  async function version(doi, versionedId, signal) {
    const [, pmcid] = versionPattern.exec(versionedId);
    const metadata = await json(bucket + "metadata/" + versionedId + ".json", signal);
    if (!metadata || metadata.pmcid !== pmcid || versionedId !== pmcid + "." + metadata.version ||
        normalizedDoi(metadata.doi) !== doi || metadata.is_pmc_openaccess !== true || !licenses.has(metadata.license_code)) return null;
    const path = versionedId + "/" + versionedId + ".pdf";
    const prefix = "s3://pmc-oa-opendata/" + path + "?md5=";
    const checksum = typeof metadata.pdf_url === "string" && metadata.pdf_url.startsWith(prefix) && metadata.pdf_url.slice(prefix.length);
    if (!checksum || !checksumPattern.test(checksum)) return null;
    return {versionedId, checksum, license: metadata.license_code, manuscript: metadata.is_manuscript === true,
      retracted: metadata.is_retracted === true, articleUrl: "https://pmc.ncbi.nlm.nih.gov/articles/" + versionedId + "/"};
  }

  return {
    async lookup(doi, cancel) {
      if (doi.includes(",")) return {doi, results: []}; // The converter treats a comma as an identifier separator.
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(12_000)]);
      const url = new URL(converter);
      url.search = new URLSearchParams({ids: doi, idtype: "doi", format: "json", versions: "yes", tool: "metis", email: contact});
      const record = await json(url, signal);
      if (record?.status !== "ok" || !Array.isArray(record.records)) throw remoteFailure();
      const candidates = new Map();
      for (const entry of record.records) {
        if (normalizedDoi(entry?.doi) !== doi || !Array.isArray(entry.versions)) continue;
        for (const candidate of entry.versions) {
          if (typeof candidate?.pmcid === "string" && versionPattern.test(candidate.pmcid) &&
              candidate.pmcid.split(".")[0] === entry.pmcid) candidates.set(candidate.pmcid, candidate.current === true);
        }
      }
      const versions = [...candidates].sort((left, right) => Number(right[1]) - Number(left[1]));
      const results = [];
      for (let start = 0; start < versions.length; start += 4) {
        const batch = await Promise.all(versions.slice(start, start + 4).map(([id]) => version(doi, id, signal)));
        results.push(...batch.filter(Boolean));
      }
      return {doi, results};
    },
    async download({doi, versionedId, checksum}, cancel, maxBytes = attachmentPdfLimit) {
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
      const source = await version(doi, versionedId, signal);
      if (source?.checksum !== checksum) throw new ApiError(409, "This PDF changed or is unavailable. Look up PubMed Central versions again.");
      const name = versionedId + ".pdf";
      const response = await request(bucket + versionedId + "/" + name, signal);
      if (!response) throw new ApiError(409, "This PDF is no longer available. Look up PubMed Central versions again.");
      async function* verified() {
        const hash = createHash("md5");
        try {
          for await (const chunk of response.body) {
            hash.update(chunk);
            yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          }
        } catch { throw remoteFailure(); }
        if (hash.digest("hex") !== checksum) throw new ApiError(409, "The downloaded PDF changed. Look up PubMed Central versions again.");
      }
      try {
        return {source, name, body: checkedPdfBody(verified(), maxBytes, Number(response.headers.get("content-length")))};
      } catch (error) {
        await response.body.cancel().catch(() => {});
        throw error;
      }
    }
  };
}
