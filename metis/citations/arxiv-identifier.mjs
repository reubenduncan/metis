export function arxivIdentifier(value) {
  if (typeof value !== "string") return null;
  const match = /^([0-9]{4}\.[0-9]{4,5}|[a-z][a-z-]*(?:\.[a-z]{2})?\/[0-9]{7})(?:v([1-9][0-9]{0,5}))?$/i.exec(value);
  if (!match) return null;
  const id = match[1].toLowerCase().replace(/\.[a-z]{2}(?=\/)/, "");
  return {id, version: match[2] ? Number(match[2]) : null};
}

export function arxivReference(reference) {
  const doi = typeof reference?.DOI === "string" && /^(?:(?:https?:\/\/(?:dx\.)?doi\.org\/)|doi:\s*)?10\.48550\/arxiv\.(.+)$/i
    .exec(reference.DOI.trim());
  const fromDoi = doi ? arxivIdentifier(doi[1]) : null;
  let fromUrl;
  if (typeof reference?.URL === "string" && reference.URL) {
    try {
      const url = new URL(reference.URL);
      if (["http:", "https:"].includes(url.protocol) && ["arxiv.org", "www.arxiv.org"].includes(url.hostname) &&
          !url.port && !url.username && !url.password) {
        const path = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/.exec(url.pathname);
        if (path) fromUrl = arxivIdentifier(path[1]);
      }
    } catch {}
  }
  if (fromDoi && fromUrl && fromDoi.id !== fromUrl.id) return null;
  return fromUrl || fromDoi ? {id: (fromUrl ?? fromDoi).id, version: fromUrl?.version ?? fromDoi?.version ?? null} : null;
}

export const arxivOrigin = "https://arxiv.org";
const licenses = {by: "CC BY", "by-sa": "CC BY-SA", "by-nd": "CC BY-ND"};

export function arxivProvenance(versionedId, licenseUrl) {
  const edition = arxivIdentifier(versionedId);
  if (!edition?.version || typeof licenseUrl !== "string") return null;
  const label = edition.id + "v" + edition.version;
  const source = {versionedId: label, articleUrl: arxivOrigin + "/abs/" + label};
  if (/^https?:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/$/.test(licenseUrl)) {
    return {...source, license: "CC0 1.0", licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/"};
  }
  const match = /^https?:\/\/creativecommons\.org\/licenses\/(by|by-sa|by-nd)\/(1\.0|2\.0|2\.5|3\.0|4\.0)\/$/.exec(licenseUrl);
  return match ? {...source, license: licenses[match[1]] + " " + match[2],
    licenseUrl: "https://creativecommons.org/licenses/" + match[1] + "/" + match[2] + "/"} : null;
}

export function mergeArxivVersions(previous, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return previous;
  const versions = Array.isArray(previous) ? previous : [];
  const merged = [...versions];
  const key = entry => entry?.versionedId + " " + entry?.licenseUrl;
  const seen = new Set(versions.flatMap(entry =>
    typeof entry?.versionedId === "string" && typeof entry.licenseUrl === "string" ? [key(entry)] : []));
  for (const entry of incoming) {
    const source = arxivProvenance(entry?.versionedId, entry?.licenseUrl);
    if (!source || seen.has(key(source))) continue;
    seen.add(key(source));
    merged.push(source);
  }
  return merged.length > versions.length ? merged : previous;
}
