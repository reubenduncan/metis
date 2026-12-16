import {normalizedDoi} from "./doi.mjs";
import {bookIsbns, singleIsbn} from "./isbns.mjs";
import {normalizedUrl} from "./url.mjs";

const maxIsbns = 8;
const isbnList = /^\d{13}(?:,\d{13}){0,7}$/;
const digest = /^[a-f0-9]{64}$/;
const itemType = /^[a-z][a-z0-9_-]{0,47}$/;

export function referenceIdentifiers({doi = null, isbn = null, urlDigest = null, type = null}) {
  const canonical = normalizedDoi(doi);
  if (doi !== null && (!canonical || canonical.length > 500)) return null;
  if (isbn !== null && (typeof isbn !== "string" || !isbnList.test(isbn) || isbn.split(",").some(number => singleIsbn(number) !== number))) return null;
  if (urlDigest !== null || type !== null) {
    if (canonical || isbn || typeof urlDigest !== "string" || !digest.test(urlDigest) || typeof type !== "string" || !itemType.test(type)) return null;
    return {urlDigest, type};
  }
  return {...(canonical && {doi: canonical}), ...(isbn && {isbn})};
}

export async function copyReferenceIdentifiers(data) {
  const doi = normalizedDoi(data.DOI);
  const numbers = bookIsbns(data);
  const identifiers = {...(doi && doi.length <= 500 && doi.isWellFormed() && {doi}),
    ...(numbers.length > 0 && numbers.length <= maxIsbns && {isbn: numbers.join(",")})};
  if (doi || numbers.length) return identifiers;
  const url = normalizedUrl(data.URL);
  if (!url || typeof data.type !== "string" || !itemType.test(data.type) || !globalThis.crypto?.subtle) return {};
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  const urlDigest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  return {urlDigest, type: data.type};
}
