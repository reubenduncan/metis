// Portable citation data shared by the API, document adapters and offline clients.
// Importers receive a new object so caller mutations cannot alter saved snapshots.
import {dateFields} from "./dates.mjs";

const maxTransferLength = 2_000_000;
const snapshotStrings = new Set([
  "title", "container-title", "collection-title", "publisher", "publisher-place",
  "volume", "issue", "page", "edition", "DOI", "ISBN", "ISSN", "language",
  "URL", "number", "genre", "event-title", "version", "chapter-number"
]);

function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(field + " must be an object");
  }
  return value;
}

function string(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(field + " must be a nonempty string");
  }
  return value;
}

function list(value, field) {
  if (!Array.isArray(value)) throw new TypeError(field + " must be an array");
  return value;
}

export function bibliographicSnapshot(source) {
  object(source, "snapshot");
  const result = {id: string(source.id, "item id"), type: string(source.type, "item type")};
  // Use an allowlist. A library record can also contain private notes and local paths.
  for (const field of snapshotStrings) {
    if (source[field] !== undefined) result[field] = string(source[field], field);
  }
  for (const field of ["author", "editor", "translator"]) {
    if (source[field] === undefined) continue;
    result[field] = list(source[field], field).map(person => {
      object(person, "creator");
      const name = {};
      for (const key of ["literal", "family", "given", "suffix", "dropping-particle", "non-dropping-particle"]) {
        if (person[key] !== undefined) name[key] = string(person[key], key);
      }
      if (!name.literal && !name.family && !name.given) throw new TypeError("empty creator");
      return name;
    });
  }
  for (const field of dateFields) {
    if (source[field] === undefined) continue;
    const date = object(source[field], field);
    if (date.literal !== undefined) {
      result[field] = {literal: string(date.literal, field)};
    } else {
      const parts = list(date["date-parts"], field);
      if (!parts.length || parts.length > 2) throw new TypeError("invalid date range");
      result[field] = {"date-parts": parts.map(part => {
        if (!Array.isArray(part) || !part.length || part.length > 3 ||
            part.some(n => !Number.isSafeInteger(n))) throw new TypeError("invalid date parts");
        return [...part];
      })};
    }
  }
  return result;
}

export function portableManifest(input) {
  object(input, "manifest");
  if (input.version !== 1) throw new TypeError("unsupported citation manifest version");
  const items = list(input.items, "items").map(bibliographicSnapshot);
  const ids = new Set(items.map(item => item.id));
  if (ids.size !== items.length) throw new TypeError("duplicate item snapshot");
  const occurrences = new Set();
  const clusters = list(input.clusters, "clusters").map(cluster => {
    object(cluster, "cluster");
    const id = string(cluster.id, "occurrence id");
    if (occurrences.has(id)) throw new TypeError("duplicate occurrence id");
    occurrences.add(id);
    const references = list(cluster.references, "references").map(reference => {
      object(reference, "reference");
      if (!ids.has(reference.id)) throw new TypeError("missing item snapshot");
      const entry = {id: reference.id};
      for (const key of ["locator", "label", "prefix", "suffix"]) {
        if (reference[key] !== undefined) entry[key] = string(reference[key], key);
      }
      if (reference["suppress-author"] !== undefined) {
        if (typeof reference["suppress-author"] !== "boolean") throw new TypeError("invalid suppress-author");
        entry["suppress-author"] = reference["suppress-author"];
      }
      return entry;
    });
    if (!references.length) throw new TypeError("empty citation cluster");
    if (cluster.noteIndex !== undefined) {
      if (!Number.isSafeInteger(cluster.noteIndex) || cluster.noteIndex < 0) throw new TypeError("invalid note index");
      return {id, references, noteIndex: cluster.noteIndex};
    }
    return {id, references};
  });
  return {
    version: 1, style: string(input.style, "style"), styleVersion: string(input.styleVersion, "style version"),
    locale: string(input.locale, "locale"), localeVersion: string(input.localeVersion, "locale version"),
    items, clusters
  };
}

// ASCII transfer text can be carried by a host that strips native document metadata.
export function encodeTransfer(input) {
  const marker = "[[METIS-CITES/1/" + encodeURIComponent(JSON.stringify(portableManifest(input))) + "]]";
  if (marker.length > maxTransferLength) throw new RangeError("citation manifest exceeds transfer limit");
  return marker;
}

export function decodeTransfer(marker) {
  const prefix = "[[METIS-CITES/1/";
  if (typeof marker !== "string" || marker.length > maxTransferLength ||
      !marker.startsWith(prefix) || !marker.endsWith("]]")) throw new TypeError("invalid citation marker");
  return portableManifest(JSON.parse(decodeURIComponent(marker.slice(prefix.length, -2))));
}
