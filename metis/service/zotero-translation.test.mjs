import assert from "node:assert/strict";
import {once} from "node:events";
import test from "node:test";
import mapping from "../citations/zotero-mapping.json" with {type: "json"};
import {apiServer} from "./server.mjs";
import {zoteroTranslator} from "./zotero-translation.mjs";

const article = {key: "V5F42RWM", itemType: "journalArticle", title: "From a Zotero web translator",
  DOI: "https://doi.org/10.5555/Translated", url: "https://press.example.org/article/canonical?tracking=1",
  publicationTitle: "Research Letters", date: "2025-07-08", creators: [
    {creatorType: "author", firstName: "Ada", lastName: "Campos"},
    {creatorType: "author", name: "Field Research Group"},
    {creatorType: "editor", firstName: "Jae", lastName: "Lim"}
  ]};

test("Zotero web translation is scoped to capture, limits outgoing page data and ignores unrelated attachments", async t => {
  let outbound = 0;
  const translate = zoteroTranslator({endpoint: "http://translator:1969", fetcher: async (url, options) => {
    assert.equal(url.href, "http://translator:1969/web");
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, {"content-type": "text/plain; charset=utf-8"});
    outbound++;
    switch (options.body) {
      case "https://press.example.org/article/59": return Response.json([
        article,
        {itemType: "note", parentItem: article.key, note: "Translator notes"},
        {itemType: "attachment", parentItem: "SOMEONEELSE", url: "https://press.example.org/elsewhere.pdf", contentType: "application/pdf"},
        {itemType: "attachment", parentItem: article.key, url: "https://cdn.example.org/document.pdf", contentType: "application/pdf"},
        {itemType: "attachment", parentItem: article.key, url: "https://press.example.org/document?format=PDF#page=5", contentType: "application/pdf"}
      ]);
      case "https://press.example.org/multiple": return Response.json({items: {id: "One", second: "Two"}}, {status: 300});
      case "https://press.example.org/pair": return Response.json([article, {...article, key: "OTHER"}]);
      case "https://press.example.org/large": return new Response(new Uint8Array(1_000_001));
      case "https://journals.plos.org/plosone/article?id=10.1371%2Fjournal.pone.0251194":
        return Response.json([{...article, url: options.body, DOI: "10.1371/journal.pone.0251194"}]);
      default: return new Response(null, {status: 503});
    }
  }});
  const roles = {editor: "editor", reader: "reader", browser: "capture"};
  const server = apiServer(scope => scope === "fixture" ? {authenticate: async token =>
    Object.hasOwn(roles, token) ? {id: token, name: token, role: roles[token]} : null} : null,
  {translate, ready: async () => true});
  server.listen(0, "127.0.0.1");
  t.after(() => server.shutdown());
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/fixture";
  const session = await fetch(base + "/session", {headers: {authorization: "Bearer browser"}});
  assert.equal((await session.json()).zoteroTranslation, true);
  const request = (url, token = "browser") => fetch(base + "/capture/translate", {method: "POST",
    headers: {authorization: "Bearer " + token, "content-type": "application/json"}, body: JSON.stringify({url})});
  for (const url of ["https://127.0.0.1/article", "https://[::1]/article", "https://publisher.localhost./article",
    "http://press.example.org/article", "https://person:secret@press.example.org/article", "https://press.example.org:9443/article"]) {
    assert.equal((await request(url)).status, 400);
  }
  const target = "https://press.example.org/article/59?private=secret#selection";
  assert.equal((await request(target, "reader")).status, 403);
  assert.equal((await request(target, "other-library-token")).status, 401);
  assert.equal(outbound, 0);
  const response = await request(target);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {result: {reference: {title: article.title, type: "article-journal",
    URL: "https://press.example.org/article/canonical", DOI: "10.5555/translated", "container-title": "Research Letters",
    issued: {"date-parts": [[2025, 7, 8]]}, author: [{given: "Ada", family: "Campos"}, {literal: "Field Research Group"}],
    editor: [{given: "Jae", family: "Lim"}]}, pdf: "https://press.example.org/document?format=PDF"}});
  for (const path of ["multiple", "pair"]) {
    assert.deepEqual(await (await request("https://press.example.org/" + path, "editor")).json(), {result: null});
  }
  const plos = "https://journals.plos.org/plosone/article?id=10.1371%2Fjournal.pone.0251194";
  const plosPreview = await request(plos + "&credential=never-forward#details");
  assert.equal((await plosPreview.json()).result.reference.URL, plos);
  assert.equal((await request("https://press.example.org/unavailable")).status, 502);
  assert.equal((await request("https://press.example.org/large")).status, 502);
  assert.equal(outbound, 6);
});

test("Zotero translation carries typed titles, specialist creators and citation metadata through capture", async () => {
  const legal = {key: "CASE0001", itemType: "case", caseName: "River Watch v. Land Office", court: "Regional Court",
    docketNumber: "42-R", reporter: "Regional Reports", reporterVolume: 17, firstPage: 21, dateDecided: "2004-03-09",
    url: "https://press.example.org/case?private=1", notes: [{note: "Private notes"}], archiveLocation: "/local/files"};
  const film = {itemType: "film", title: "Survey footage", distributor: "Field Studio", genre: "Documentary", videoRecordingFormat: "Film",
    creators: [{creatorType: "director", firstName: "Akira", lastName: "Mori"},
      {creatorType: "scriptwriter", lastName: "Sounding Lab", fieldMode: 1}]};
  const event = {itemType: "presentation", title: "Coastal surveys", meetingName: "Coastal Conference", place: "Bristol",
    date: "Spring 2024", creators: [{creatorType: "presenter", firstName: "Ana", lastName: "Silva"}]};
  const records = new Map([["/case", legal], ["/film", film], ["/event", event]]);
  const translate = zoteroTranslator({endpoint: "http://translator:1969", fetcher: async (_url, {body}) => {
    const record = records.get(new URL(body).pathname);
    return Response.json(record === legal ? [legal,
      {itemType: "attachment", parentItem: legal.key, contentType: "application/pdf", url: "https://press.example.org/case.pdf"}]
      : [record]);
  }});
  assert.deepEqual((await translate("https://press.example.org/case?secret=1")).result, {reference: {
    type: "legal_case", title: legal.caseName, authority: legal.court, number: legal.docketNumber,
    "container-title": legal.reporter, volume: "17", page: "21", issued: {"date-parts": [[2004, 3, 9]]},
    URL: "https://press.example.org/case"}, pdf: "https://press.example.org/case.pdf"});
  assert.deepEqual((await translate("https://press.example.org/film")).result.reference, {
    title: film.title, URL: "https://press.example.org/film", type: "motion_picture", publisher: "Field Studio",
    genre: "Documentary", medium: "Film", director: [{given: "Akira", family: "Mori"}], "script-writer": [{literal: "Sounding Lab"}]
  });
  assert.deepEqual((await translate("https://press.example.org/event")).result.reference, {
    title: event.title, URL: "https://press.example.org/event", type: "speech", "event-title": "Coastal Conference",
    "event-place": "Bristol", issued: {literal: "Spring 2024"}, author: [{given: "Ana", family: "Silva"}]
  });
  const url = "https://press.example.org/reference";
  for (const [itemType, type] of Object.entries(mapping.types)) {
    const titleField = mapping.baseFields[itemType]?.title ?? "title";
    const preview = zoteroTranslator({endpoint: "http://translator:1969",
      fetcher: async () => Response.json([{itemType, [titleField]: "Pinned example"}])});
    assert.deepEqual((await preview(url)).result.reference, {title: "Pinned example", URL: url, type,
      ...(itemType === "preprint" && {genre: "Preprint"})}, itemType);
  }
});

test("arXiv translation preserves the preprint identity and explicitly requested PDF revision", async () => {
  const generic = {itemType: "webpage", title: "Preprint from embedded metadata", websiteTitle: "arXiv.org"};
  const translate = zoteroTranslator({endpoint: "http://translator:1969", fetcher: async (_url, {body}) => {
    if (body === "https://arxiv.org/abs/1706.03762") return Response.json([
      {...generic, url: body, attachments: [{url: "https://arxiv.org/pdf/1706.03762", contentType: "application/pdf"}]}
    ]);
    return Response.json([{...generic, itemType: "journalArticle", DOI: "10.5555/published-journal-version",
      publicationTitle: "Journal of Published Versions", url: "https://arxiv.org/abs/math.GT/0309136"}]);
  }});
  const modern = await translate("https://arxiv.org/abs/1706.03762?tracking=drop");
  assert.deepEqual(modern.result, {
    reference: {title: generic.title, type: "article", publisher: "arXiv", genre: "Preprint", number: "1706.03762",
      DOI: "10.48550/arxiv.1706.03762", URL: "https://arxiv.org/abs/1706.03762"},
    pdf: "https://arxiv.org/pdf/1706.03762"
  });
  const historical = await translate("https://arxiv.org/abs/math.GT/0309136v3#section");
  assert.deepEqual(historical.result, {
    reference: {title: generic.title, type: "article", publisher: "arXiv", genre: "Preprint", number: "math.GT/0309136",
      DOI: "10.48550/arxiv.math.gt/0309136", URL: "https://arxiv.org/abs/math.GT/0309136"},
    pdf: "https://arxiv.org/pdf/math.GT/0309136v3"
  });
  const unrelated = await translate("https://elsewhere.example.org/abs/math.GT/0309136v3");
  assert.equal(unrelated.result.reference.DOI, "10.5555/published-journal-version");
  assert.equal(unrelated.result.pdf, undefined);
});

test("a real Zotero Translation Server returns publisher metadata and ignores child notes", {
  skip: !process.env.METIS_TEST_LIVE_ZOTERO_URL && "Requires a local Zotero Translation Server"
}, async () => {
  const translate = zoteroTranslator({endpoint: process.env.METIS_TEST_LIVE_ZOTERO_URL});
  const {result: nature} = await translate("https://www.nature.com/articles/nature12373");
  assert.equal(nature?.reference.DOI, "10.1038/nature12373");
  assert.equal(nature.reference.type, "article-journal");
  assert.match(nature.reference.title, /thermometry/i);
  assert.equal(nature.reference.author[0].family, "Kucsko");
  const {result: arxiv} = await translate("https://arxiv.org/abs/1706.03762");
  assert.equal(arxiv?.reference.DOI, "10.48550/arxiv.1706.03762");
  assert.equal(arxiv.reference.type, "article");
  const plos = "https://journals.plos.org/plosone/article?id=10.1371%2Fjournal.pone.0251194";
  const {result: plosArticle} = await translate(plos + "&tracking=drop#details");
  assert.equal(plosArticle?.reference.DOI, "10.1371/journal.pone.0251194");
  assert.equal(plosArticle.reference.URL, plos);
  const {result: ruling} = await translate("https://www.law.cornell.edu/supct/html/01-618.ZD1.html");
  assert.equal(ruling?.reference.type, "legal_case");
  assert.match(ruling.reference.title, /Eldred/i);
  assert.ok(ruling.reference.authority);
});
