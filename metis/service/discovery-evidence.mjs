import {timingSafeEqual} from "node:crypto";
import {captureMetadata} from "./capture.mjs";
import {ApiError} from "./errors.mjs";
import {normalizedDoi} from "./identifiers.mjs";

const catalogues = new Map([["Crossref", "https://api.crossref.org/works/"], ["DataCite", "https://api.datacite.org/dois/"]]);
const offerLifetime = 60 * 60 * 1000;
const signed = (library, data, evidence, expiresAt) => JSON.stringify([library, data, evidence, expiresAt]);

export function mergeDiscoveryCandidates(first, next) {
  const sources = new Map();
  for (const source of [...(first.sources ?? [first.evidence]), ...(next.sources ?? [next.evidence])]) {
    if (source && !sources.has(source.provider)) sources.set(source.provider, source);
  }
  return sources.size > 1 ? {...first, sources: [...sources.values()]} : first;
}

export function catalogueEvidence(input) {
  const doi = normalizedDoi(input?.doi);
  if (!doi || !Array.isArray(input.sources)) return undefined;
  const sources = new Map();
  for (const entry of input.sources) {
    const base = catalogues.get(entry?.provider);
    const url = base && base + encodeURIComponent(doi);
    if (url && entry.url === url) sources.set(entry.provider, {provider: entry.provider, url});
  }
  if (!sources.size) return undefined;
  return {doi, sources: [...sources.values()].sort((a, b) => a.provider.localeCompare(b.provider, "en"))};
}

export function mergeCatalogueEvidence(previous, next) {
  const prior = catalogueEvidence(previous);
  if (prior?.doi !== next.doi) return next;
  return catalogueEvidence({doi: next.doi, sources: [...prior.sources, ...next.sources]});
}

function candidateEvidence(doi, {evidence: primary, sources = [primary]}) {
  const evidence = catalogueEvidence({doi, sources});
  if (!evidence || evidence.sources.length !== sources.length ||
      !evidence.sources.some(source => source.provider === primary?.provider && source.url === primary.url)) return undefined;
  return evidence;
}

export function offerDiscoveryResults(result, library, sign, now = Date.now()) {
  if (!sign || !Array.isArray(result.results)) return result;
  const expiresAt = now + offerLifetime;
  return {...result, results: result.results.map(candidate => {
    const evidence = candidateEvidence(candidate.data?.DOI, candidate);
    if (!evidence) return candidate;
    const data = captureMetadata(candidate.data);
    return {...candidate, offer: expiresAt + "." + sign(signed(library, data, evidence, expiresAt))};
  })};
}

export function readDiscoveryOffer(input, library, sign) {
  const invalid = () => new ApiError(400, "Choose a valid discovery result for this library");
  if (!sign || typeof input?.offer !== "string" || !input.data || typeof input.data !== "object") throw invalid();
  const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(input.offer);
  if (!match) throw invalid();
  const expiresAt = Number(match[1]);
  const data = captureMetadata(input.data);
  const evidence = candidateEvidence(data.DOI, input);
  if (!evidence || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(signed(library, data, evidence, expiresAt))))) throw invalid();
  return {data, evidence, expiresAt};
}
