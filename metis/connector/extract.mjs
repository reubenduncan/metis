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
  const citationTitle = first("citation_title", "dc.title", "dcterms.title");
  const data = {
    title: citationTitle || first("og:title") || document.title || location.hostname,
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
  function issuedFrom(value) {
    const parts = value?.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?(?=T|\s|$)/);
    if (parts) return {"date-parts": [parts.slice(1).filter(Boolean).map(Number)]};
  }
  const issued = issuedFrom(first("citation_publication_date", "citation_date", "dc.date", "dcterms.issued"));
  if (issued) data.issued = issued;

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

  function structuredReference() {
    const types = {Movie: "motion_picture", TVEpisode: "broadcast", TVSeries: "broadcast", PodcastEpisode: "broadcast",
      ScholarlyArticle: "article", NewsArticle: "article-newspaper", Report: "report", Article: "article", Book: "book",
      Chapter: "chapter", Dataset: "dataset", Legislation: "legislation", SoftwareSourceCode: "software", SoftwareApplication: "software"};
    const list = value => Array.isArray(value) ? value : value == null ? [] : [value];
    const text = value => typeof value === "string" ? value.trim().slice(0, 4000) : Number.isFinite(value) ? String(value) : "";
    const schemaUrl = /^https?:\/\/schema\.org\/?$/i;
    const schemaType = /^https?:\/\/schema\.org\//i;
    const hasSchema = context => list(context).some(value => schemaUrl.test(text(value)) ||
      schemaUrl.test(text(value?.["@vocab"])) || schemaUrl.test(text(value?.schema)));
    const typeNames = node => list(node?.["@type"]).map(value => text(value).replace(schemaType, "").replace(/^schema:/, ""));
    const address = value => sameOrigin(text(typeof value === "object" ? value?.["@id"] ?? value?.url : value));
    const idFor = value => address(value) ?? text(typeof value === "object" ? value?.["@id"] : value);
    const nodes = [];
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    let remainingChars = 512000;
    for (let index = 0; index < Math.min(scripts.length, 24) && remainingChars > 0; index++) {
      const source = scripts[index].textContent;
      if (!source || source.length > remainingChars) continue;
      remainingChars -= source.length;
      let parsed;
      try { parsed = JSON.parse(source); } catch { continue; }
      const queue = list(parsed).slice(0, 256).map(node => [node, false]);
      for (let i = 0; i < queue.length && nodes.length < 256; i++) {
        const [node, inherited] = queue[i];
        if (!node || typeof node !== "object") continue;
        const schema = node["@context"] === undefined ? inherited : hasSchema(node["@context"]);
        if (schema || list(node["@type"]).some(type => schemaType.test(text(type)))) nodes.push(node);
        queue.push(...list(node["@graph"]).slice(0, 256 - queue.length).map(child => [child, schema]));
      }
    }
    const byId = new Map();
    for (const node of nodes) {
      const id = node["@id"] && idFor(node);
      if (id) byId.set(id, {...byId.get(id), ...node});
    }
    const resolve = value => (typeof value !== "object" || value?.["@id"] ? byId.get(idFor(value)) : undefined) ?? value;
    function named(value) {
      const entry = list(value)[0];
      return text(typeof entry === "object" ? resolve(entry)?.name : entry);
    }
    const key = value => address(value)?.split("#", 1)[0];
    const pageKeys = new Set([key(location.href), key(canonical)].filter(Boolean));
    const matchesPage = value => list(value).some(link => pageKeys.has(key(link)));
    const describe = node => {
      const names = typeNames(node), kind = Object.keys(types).find(name => names.includes(name));
      const title = text(node?.headline) || text(node?.name);
      return kind && title ? {node, kind, title} : undefined;
    };
    const primaryLinks = nodes.filter(node => typeNames(node).some(type => ["WebPage", "ItemPage", "CollectionPage"].includes(type)) &&
      ((!node.url && !node["@id"]) || matchesPage(node.url) || matchesPage(node["@id"])))
      .flatMap(node => list(node.mainEntity).map(resolve));
    const primary = [...new Set(primaryLinks)];
    let chosen;
    if (primary.length) {
      if (primary.length === 1) chosen = describe(primary[0]);
    } else {
      const candidates = [...new Set(nodes.map(resolve))].map(describe).filter(Boolean);
      const anchored = candidates.filter(({node}) => [node.url, node["@id"], node.mainEntityOfPage].some(matchesPage));
      if (anchored.length === 1) chosen = anchored[0];
      if (!anchored.length && candidates.length === 1) {
        const [candidate] = candidates;
        const {node} = candidate;
        if (!node.url && !node["@id"] && !node.mainEntityOfPage) chosen = candidate;
      }
    }
    if (!chosen) return;
    const {node, kind, title} = chosen;
    const parents = [];
    for (let parent = resolve(list(node.isPartOf)[0]); parent && typeof parent === "object" && parents.length < 4 && !parents.includes(parent);
      parent = resolve(list(parent.isPartOf)[0])) parents.push(parent);
    const parentOfType = kind => parents.find(parent => typeNames(parent).includes(kind));
    const journal = parentOfType("Periodical"), container = journal ?? parents.find(parent => named(parent));
    const start = text(node.pageStart), end = text(node.pageEnd);
    const fields = {title, type: kind === "ScholarlyArticle" && journal ? "article-journal" : types[kind],
      "container-title": named(container), publisher: named(node.publisher ?? journal?.publisher),
      ISBN: text(node.isbn), ISSN: text(node.issn ?? journal?.issn),
      volume: text(node.volumeNumber ?? parentOfType("PublicationVolume")?.volumeNumber),
      issue: text(node.issueNumber ?? parentOfType("PublicationIssue")?.issueNumber),
      page: text(node.pagination) || (start && end && start !== end ? `${start}-${end}` : start || end),
      language: text(node.inLanguage) || named(node.inLanguage), genre: text(list(node.genre)[0]),
      version: text(node.softwareVersion ?? node.version),
      issued: issuedFrom(text(node.legislationDate ?? node.datePublished))};
    if (kind === "Legislation") Object.assign(fields, {number: text(node.legislationIdentifier),
      authority: named(node.legislationPassedBy), jurisdiction: named(node.jurisdiction), genre: text(node.legislationType)});
    const doiResolver = /^https?:\/\/(?:dx\.)?doi\.org\//i;
    const identifierText = entry => text(typeof entry === "object" ? entry?.value ?? entry?.["@id"] : entry);
    const linkedDois = [...list(node.sameAs).slice(0, 16), node["@id"]].map(identifierText).filter(value => doiResolver.test(value));
    const identifiers = list(node.identifier).slice(0, 16).map(identifierText);
    const dois = new Set();
    for (const identifier of [...identifiers, ...linkedDois]) {
      let doi = identifier.replace(/^doi:\s*/i, "");
      if (doiResolver.test(doi)) {
        try { doi = decodeURIComponent(new URL(doi).pathname.slice(1)); } catch { continue; }
      }
      if (doi.length <= 500 && /^10\.\d{4,9}\/[^\s\p{Cc}]+$/u.test(doi)) dois.add(doi.toLowerCase());
    }
    if (dois.size === 1) fields.DOI = dois.values().next().value;
    for (const [role, key] of Object.entries({author: "author", editor: "editor", translator: "translator", director: "director",
      producer: "producer", performer: "actor"})) {
      const names = list(node[key]).slice(0, 100).flatMap(entry => {
        const person = resolve(entry);
        const given = text(person?.givenName), family = text(person?.familyName);
        const literal = named(person);
        return given || family ? [{...(given && {given}), ...(family && {family})}]
          : literal && !/^https?:\/\//i.test(literal) ? [{literal}] : [];
      });
      if (names.length) fields[role] = names;
    }
    return fields;
  }

  const structured = structuredReference();
  if (structured && (data.type === "webpage" || data.type === structured.type ||
      (structured.type === "article" && ["article-journal", "paper-conference"].includes(data.type)))) {
    if (!citationTitle) data.title = structured.title;
    if (data.type === "webpage") data.type = structured.type;
    for (const [field, value] of Object.entries(structured)) {
      if (value) data[field] ??= value;
    }
  }
  const links = [
    ...(values.get("citation_pdf_url") ?? []),
    ...(values.get("eprints.document_url") ?? []),
    document.head?.querySelector('link[rel~="alternate"][type="application/pdf"]')?.getAttribute("href")
  ];
  const pdf = links.map(sameOrigin).find(Boolean);
  return {reference: data, pdf, pdfAdvertised: links.some(Boolean), origin: location.origin};
}
