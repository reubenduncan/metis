// Chrome serializes this function into the page. Keep all dependencies local
// to its body and return data only. The API credential stays in the worker.
export function pageReference() {
  const values = new Map();
  for (const tag of document.head?.querySelectorAll("meta[content]") ?? []) {
    const key = (tag.name || tag.getAttribute("property") || "").toLowerCase();
    if (!/^(citation_|dc\.|dcterms\.|eprints\.|og:)/.test(key)) continue;
    const value = tag.content.trim().slice(0, 4000);
    if (value) {
      const entries = values.get(key) ?? [];
      if (entries.length < 100) entries.push(value);
      values.set(key, entries);
    }
  }
  function first(...keys) {
    for (const key of keys) if (values.has(key)) return values.get(key)[0];
  }
  const data = {
    title: first("citation_title", "dc.title", "dcterms.title", "og:title") || document.title || location.hostname,
    type: first("citation_journal_title") ? "article-journal"
      : first("citation_conference_title") ? "paper-conference" : first("citation_isbn") ? "book" : "webpage",
    URL: location.href
  };
  function sameOrigin(value) {
    if (!value) return;
    try {
      const url = new URL(value, document.baseURI);
      if (/^https?:$/.test(url.protocol) && url.origin === location.origin && !url.username && !url.password) return url.href;
    } catch {}
  }
  const canonical = document.head?.querySelector('link[rel~="canonical"]')?.getAttribute("href");
  data.URL = sameOrigin(canonical) ?? data.URL;
  for (const [target, keys] of Object.entries({
    "container-title": ["citation_journal_title", "citation_conference_title"],
    publisher: ["citation_publisher", "dc.publisher"],
    DOI: ["citation_doi"],
    ISBN: ["citation_isbn"],
    ISSN: ["citation_issn"],
    volume: ["citation_volume"],
    issue: ["citation_issue"],
    language: ["citation_language", "dc.language"]
  })) {
    const value = first(...keys);
    if (value) data[target] = value;
  }
  if (!data.DOI) {
    const identifier = first("dc.identifier", "dcterms.identifier");
    if (identifier && /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\//i.test(identifier)) data.DOI = identifier;
  }
  const firstPage = first("citation_firstpage"), lastPage = first("citation_lastpage");
  if (firstPage) data.page = lastPage ? firstPage + "-" + lastPage : firstPage;
  const authors = values.get("citation_author") ?? values.get("dc.creator") ?? values.get("dcterms.creator");
  if (authors) data.author = authors.map(literal => ({literal}));
  const date = first("citation_publication_date", "citation_date", "dc.date", "dcterms.issued");
  const parts = date?.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?(?=T|\s|$)/);
  if (parts) data.issued = {"date-parts": [parts.slice(1).filter(Boolean).map(Number)]};

  const arxiv = location.origin === "https://arxiv.org" && first("citation_title") &&
    location.pathname.match(/^\/abs\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v[1-9]\d*)?$/);
  if (arxiv) {
    const [, number, selectedVersion] = arxiv;
    const label = document.querySelector(".submission-history > strong:last-of-type")?.textContent.trim();
    const version = selectedVersion ?? label?.match(/^\[(v[1-9]\d*)\]$/)?.[1] ?? "";
    const reference = {title: data.title, type: "article", genre: "Preprint", publisher: "arXiv", number,
      DOI: "10.48550/arxiv." + number.toLowerCase(), URL: location.origin + "/abs/" + number, issued: data.issued};
    if (authors) reference.author = authors.map(literal => {
      const [, family, given] = literal.match(/^([^,]+),\s*([^,]+)$/) ?? [];
      return family && given ? {family: family.trim(), given: given.trim()} : {literal};
    });
    return {reference, extractor: "arxiv", pdf: location.origin + "/pdf/" + number + version,
      pdfTitle: "arXiv " + number.replace("/", "-") + version, pdfAdvertised: true, origin: location.origin};
  }
  const links = [
    ...(values.get("citation_pdf_url") ?? []),
    ...(values.get("eprints.document_url") ?? []),
    document.head?.querySelector('link[rel~="alternate"][type="application/pdf"]')?.getAttribute("href")
  ];
  const pdf = links.map(sameOrigin).find(Boolean);
  return {reference: data, pdf, pdfAdvertised: links.some(Boolean), origin: location.origin};
}
