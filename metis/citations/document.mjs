import {decodeTransfer, encodeTransfer, portableManifest} from "./manifest.mjs";

export function readDocumentMarkers(markers) {
  if (!Array.isArray(markers) || !markers.length) throw new TypeError("Expected document citation markers");
  const docs = markers.map(marker => {
    const doc = decodeTransfer(marker);
    if (doc.clusters.length !== 1) throw new TypeError("Expected one citation occurrence per anchor");
    return doc;
  });
  const {style, locale, styleVersion, localeVersion} = docs[0];
  for (const [index, doc] of docs.entries()) {
    if (doc.style !== style || doc.styleVersion !== styleVersion ||
        doc.locale !== locale || doc.localeVersion !== localeVersion) {
      throw new TypeError("Conflicting document citation settings at occurrence " + (index + 1));
    }
  }
  return docs;
}

function citedSnapshots(doc) {
  const ids = new Set(doc.clusters[0].references.map(ref => ref.id));
  return doc.items.filter(item => ids.has(item.id));
}

export function documentSources(docs) {
  const sources = new Map();
  for (const doc of docs) {
    for (const item of citedSnapshots(doc)) {
      if (!sources.has(item.id)) sources.set(item.id, []);
      sources.get(item.id).push(item);
    }
  }
  return sources;
}

// Host adapters supply occurrences in reading order. A copied range may
// repeat an occurrence ID.
export function assembleDocument(markers, makeId) {
  return assembleOccurrences(readDocumentMarkers(markers), makeId);
}

export function assembleOccurrences(docs, makeId = () => crypto.randomUUID()) {
  const snapshots = new Map(), occurrences = new Set(), clusters = [], repaired = [];
  const reserved = new Set(docs.map(doc => doc.clusters[0].id));
  const {style, locale, styleVersion, localeVersion} = docs[0];
  for (const [index, doc] of docs.entries()) {
    let cluster = doc.clusters[0];
    for (const item of citedSnapshots(doc)) {
      const previous = snapshots.get(item.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(item)) {
        throw new TypeError("Conflicting snapshots for source " + item.id + " at occurrence " + (index + 1));
      }
      snapshots.set(item.id, item);
    }
    if (occurrences.has(cluster.id)) {
      const id = makeId();
      if (reserved.has(id) || occurrences.has(id)) throw new TypeError("Replacement occurrence ID is already used");
      cluster = {...cluster, id};
      repaired.push(index);
    }
    occurrences.add(cluster.id);
    clusters.push(cluster);
  }
  const manifest = portableManifest({version: 1, style, locale, styleVersion, localeVersion,
    items: [...snapshots.values()], clusters});
  return {manifest, repaired};
}

export function relinkOccurrences(docs, links) {
  const replacements = new Map(), sources = [];
  for (const [sourceId, link] of links) {
    if (link.item) {
      replacements.set(sourceId, link.item);
      sources.push({sourceId, status: "linked", itemId: link.item.id, matchedBy: link.matchedBy});
    } else {
      sources.push({sourceId, status: link.status ?? "embedded"});
    }
  }
  const remapped = docs.map(doc => {
    const cluster = doc.clusters[0];
    const items = citedSnapshots(doc).map(item => replacements.get(item.id) ?? item);
    return {...doc, items, clusters: [{...cluster, references: cluster.references.map(ref => ({
      ...ref, id: replacements.get(ref.id)?.id ?? ref.id
    }))}]};
  });
  return {...assembleOccurrences(remapped), sources};
}

export function splitDocument(input) {
  const doc = portableManifest(input);
  const items = new Map(doc.items.map(item => [item.id, item]));
  return doc.clusters.map(cluster => {
    const ids = new Set(cluster.references.map(ref => ref.id));
    return encodeTransfer({...doc, clusters: [cluster], items: [...ids].map(id => items.get(id))});
  });
}
