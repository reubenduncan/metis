import assert from "node:assert/strict";
import test from "node:test";
import {dataciteCatalog, discoveryCatalog} from "./discovery.mjs";

const doi = "10.5281/zenodo.12345";
const dataset = {id: doi, attributes: {doi, types: {resourceTypeGeneral: "Dataset"},
  titles: [{title: "Translated title", titleType: "TranslatedTitle"}, {title: "Coastal observations"}],
  creators: [{name: "Field Research Consortium", nameType: "Organizational", familyName: "Ignored"},
    {givenName: "Salim", familyName: "Ali", nameType: "Personal"}, {name: "An author as deposited"}],
  publisher: {name: "Zenodo"}, publicationYear: 2025, version: "2.1", url: "https://zenodo.org/records/12345"}};
const ask = (key, value) => new URLSearchParams({[key]: value});

test("DataCite returns capturable metadata and sends a literal bibliographic search", async () => {
  const discover = dataciteCatalog({enabled: true, email: "maintainer@example.test", fetcher: async (url, options) => {
    assert.equal(url.origin, "https://api.datacite.org");
    assert.equal(url.searchParams.get("mailto"), "maintainer@example.test");
    assert.equal(options.redirect, "error");
    if (url.pathname !== "/dois") {
      assert.equal(url.pathname, "/dois/" + encodeURIComponent(doi));
      return Response.json({data: dataset});
    }
    assert.equal(url.searchParams.get("query"), '"coastal" "OR" "titles" "annual"');
    assert.equal(url.searchParams.get("page[size]"), "12");
    assert.ok(url.searchParams.get("fields[dois]").split(",").includes("version"));
    assert.ok(url.searchParams.get("resource-type-id").split(",").includes("Preprint"));
    const preprint = {id: "10.48550/arxiv.1706.03762", attributes: {...dataset.attributes, doi: "10.48550/arxiv.1706.03762",
      types: {resourceTypeGeneral: "Preprint"}, url: "javascript:example"}};
    const other = {id: "10.5555/other", attributes: {...dataset.attributes, doi: "10.5555/other", types: {resourceTypeGeneral: "Event"}}};
    return Response.json({data: [preprint, dataset, other, {...dataset, id: "10.5555/mismatch"}]});
  }});
  const exact = await discover(ask("doi", "https://doi.org/10.5281/ZENODO.12345"));
  assert.deepEqual(exact, {source: "datacite", results: [{data: {title: "Coastal observations", type: "dataset", DOI: doi,
    URL: "https://zenodo.org/records/12345", author: [{literal: "Field Research Consortium"}, {given: "Salim", family: "Ali"},
      {literal: "An author as deposited"}], publisher: "Zenodo", version: "2.1", issued: {"date-parts": [[2025]]}},
    evidence: {provider: "DataCite", url: "https://api.datacite.org/dois/" + encodeURIComponent(doi)}}]});
  const {results: [preprint, returned, ...rest]} = await discover(ask("q", "coastal OR titles:*annual"), {scholarlyOnly: true});
  assert.equal(preprint.data.type, "manuscript");
  assert.equal(preprint.data.URL, "https://doi.org/10.48550/arxiv.1706.03762");
  assert.deepEqual(returned, exact.results[0]);
  assert.deepEqual(rest, []);
  await assert.rejects(discover(ask("doi", "not a DOI")), {status: 400});
});

test("combined discovery returns an exact hit without waiting for the other catalogue", {timeout: 1500}, async () => {
  let cancelled = false;
  const crossref = (_params, {signal}) => new Promise((_, reject) => signal.addEventListener("abort", () => {
    cancelled = true;
    reject(signal.reason);
  }, {once: true}));
  const datacite = dataciteCatalog({enabled: true, fetcher: async () => Response.json({data: dataset})});
  const result = await discoveryCatalog({crossref, datacite})(ask("doi", doi));
  assert.equal(result.source, "combined");
  assert.deepEqual(result.results.map(({data}) => data.DOI), [doi]);
  assert.equal(cancelled, true);
});

test("combined catalogue search deduplicates ranked results and reports a partial outage", async () => {
  const ids = ["10.5555/paper", doi, "10.5555/preprint", "10.5555/second-paper"];
  const entry = (doi, provider) => ({data: {DOI: doi}, evidence: {provider}});
  const missing = () => { throw new Error("Unavailable"); };
  const crossref = async () => ({results: [0, 1, 3].map(index => entry(ids[index], "Crossref"))});
  const datacite = async () => ({results: [1, 2].map(index => entry(ids[index], "DataCite"))});
  const query = ask("q", "coastal research");
  const result = await discoveryCatalog({crossref, datacite})(query);
  assert.deepEqual(result.results.map(({data}) => data.DOI), ids);
  assert.equal(result.results[1].evidence.provider, "DataCite");
  const partial = await discoveryCatalog({crossref, datacite: missing})(query);
  assert.deepEqual(partial, {source: "combined", ...await crossref(), unavailable: ["datacite"]});
  await assert.rejects(discoveryCatalog({crossref: missing, datacite: missing})(query), {status: 502});
});
