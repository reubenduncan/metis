import {decodeTransfer, encodeTransfer, portableManifest} from "./manifest.mjs";

// Host adapters supply occurrences in reading order; each marker travels with
// its own visible citation. A copied range may repeat an occurrence ID.
export function assembleDocument(markers, makeId = () => crypto.randomUUID()) {
  if (!Array.isArray(markers) || !markers.length) throw new TypeError("Expected document citation markers");
  const snapshots = new Map(), occurrences = new Set(), clusters = [], repaired = [];
  const docs = markers.map(marker => {
    const doc = decodeTransfer(marker);
    if (doc.clusters.length !== 1) throw new TypeError("Expected one citation occurrence per anchor");
    return doc;
  });
  const reserved = new Set(docs.map(doc => doc.clusters[0].id));
  const {style, locale, styleVersion, localeVersion} = docs[0];
  for (const [index, doc] of docs.entries()) {
    if (doc.style !== style || doc.styleVersion !== styleVersion ||
        doc.locale !== locale || doc.localeVersion !== localeVersion) {
      throw new TypeError("Conflicting document citation settings at occurrence " + (index + 1));
    }
    const cluster = doc.clusters[0];
    const refs = new Set(cluster.references.map(ref => ref.id));
    for (const item of doc.items) {
      if (!refs.has(item.id)) continue;
      const previous = snapshots.get(item.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(item)) {
        throw new TypeError("Conflicting snapshots for source " + item.id + " at occurrence " + (index + 1));
      }
      snapshots.set(item.id, item);
    }
    if (occurrences.has(cluster.id)) {
      const id = makeId();
      if (reserved.has(id) || occurrences.has(id)) throw new TypeError("Replacement occurrence ID is already used");
      cluster.id = id;
      repaired.push(index);
    }
    occurrences.add(cluster.id);
    clusters.push(cluster);
  }
  const manifest = portableManifest({version: 1, style, locale, styleVersion, localeVersion,
    items: [...snapshots.values()], clusters});
  return {manifest, repaired};
}

export function splitDocument(input) {
  const doc = portableManifest(input);
  const items = new Map(doc.items.map(item => [item.id, item]));
  return doc.clusters.map(cluster => {
    const ids = new Set(cluster.references.map(ref => ref.id));
    return encodeTransfer({...doc, clusters: [cluster], items: [...ids].map(id => items.get(id))});
  });
}
