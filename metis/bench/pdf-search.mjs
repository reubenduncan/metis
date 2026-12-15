import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {database} from "../service/database.mjs";
import {openLibrary} from "../service/library.mjs";
import {selectResearchPdfs} from "../service/pdf-search.mjs";
import {api} from "../service/server.mjs";

const connection = process.env.DATABASE_URL;
const scope = randomUUID(), token = randomUUID(), job = randomUUID();
const library = await openLibrary(connection, scope);
const db = database(connection);
const server = api(library, scope, token, undefined, null, null);
const hash = word => createHash("sha256").update(word).digest("hex");
const terms = Object.fromEntries(["common", "material", "archivalmagnet", "standard"].map(word => [word, hash(word).slice(0, 32)]));
const perDocument = 100, documents = 1000;
const p95BudgetMs = 250;

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  for (let offset = 0; offset < documents; offset += 25) {
    const refs = Array.from({length: 25}, (_, i) => ({library: scope, item: randomUUID(), sha256: hash("fixture-" + (offset + i))}));
    await db("metis_items").insert(refs.map(({library, item}) => ({library, id: item, revision: 1, title: "Indexed source", payload: "{}"})));
    await db("metis_pdf_links").insert(refs);
    const pages = refs.flatMap(({library, sha256}) => Array.from({length: perDocument}, (_, i) => ({
      library, sha256, page: i + 1, text: "Common material in the " + (i === 0 ? "archivalmagnet" : "standard") + " record.",
      truncated: false, method: "pdf-text", created_ms: 1, job
    })));
    await db("metis_pdf_pages").insert(pages);
    const postings = pages.flatMap(({library, sha256, page}) => ["common", "material", page === 1 ? "archivalmagnet" : "standard"]
      .map(word => ({library, sha256, page, term: terms[word]})));
    for (let i = 0; i < postings.length; i += 2000) await db("metis_pdf_terms").insert(postings.slice(i, i + 2000));
  }
  const metric = samples => Number(samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1].toFixed(2));
  const report = {};
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + "/search?";
  for (const [query, expected] of [["common", 50], ["common archivalmagnet", 50], ["archivalmagnet nonexistent", 0]]) {
    const samples = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      const response = await fetch(base + new URLSearchParams({q: query}), {headers: {authorization: "Bearer " + token}});
      assert.equal(response.status, 200);
      assert.equal((await response.json()).hits.length, expected);
      if (i >= 5) samples.push(performance.now() - start);
    }
    report[query] = metric(samples);
  }
  const selection = {};
  for (const [query, expected] of [["common", 4], ["common archivalmagnet", 4], ["common standard", 4], ["nonexistent", 0]]) {
    const samples = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      const sources = await selectResearchPdfs(db, scope, {query, limit: 4});
      assert.equal(sources.length, expected);
      assert.equal(new Set(sources.map(source => source.sha256)).size, expected);
      if (query.includes("archivalmagnet")) assert.ok(sources.every(source => source.matchedPage === 1));
      if (query.includes("standard")) assert.ok(sources.every(source => source.matchedPage === 2));
      if (i >= 5) samples.push(performance.now() - start);
    }
    selection[query] = metric(samples);
  }
  console.log(JSON.stringify({engine: new URL(connection).protocol, documents, pages: documents * perDocument,
    postings: documents * perDocument * 3, p95BudgetMs, p95SearchMs: report, p95ResearchSelectionMs: selection}, null, 2));
  if ([...Object.values(report), ...Object.values(selection)].some(p95 => p95 > p95BudgetMs)) process.exitCode = 1;
} finally {
  if (server.listening) await server.shutdown();
  await library.close();
  for (const table of ["pdf_terms", "pdf_pages", "pdf_links", "items"]) await db("metis_" + table).where({library: scope}).delete();
  await db("metis_libraries").where({id: scope}).delete();
  await db.destroy();
}
