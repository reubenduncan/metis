import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {fileURLToPath} from "node:url";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {pmcProvider} from "./pmc.mjs";
import {apiServer} from "./server.mjs";
import {uploadAdmission} from "./upload-admission.mjs";

test("PubMed Central attaches the selected reusable PDF by DOI, preserves provenance and replays offline", {timeout: 25000}, async t => {
  const [scope, owner, item] = Array.from({length: 3}, randomUUID);
  const root = await mkdtemp(join(tmpdir(), "metis-pmc-"));
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  const context = libraryContext(library, scope, tokenDigest(owner), root);
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const capture = await library.members.issue({name: "Browser", role: "capture"});
  const pdf = await readFile(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const checksum = createHash("md5").update(pdf).digest("hex");
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const doi = "10.5555/pmc-test", pmcid = "PMC10009416", versionedId = pmcid + ".2";
  const file = version => `s3://pmc-oa-opendata/${pmcid}.${version}/${pmcid}.${version}.pdf?md5=${checksum}`;
  await library.put(item, randomUUID(), 0, {title: "Field atlas", type: "article-journal", DOI: doi});
  let available = true, license = "CC BY", content = pdf, downloaded = 0, fetched = 0;
  let onDownload;
  const pmc = pmcProvider({email: "metis@example.test", fetcher: async (input, options) => {
    fetched++;
    if (!available) throw new Error("Offline");
    assert.equal(options.redirect, "error");
    const url = new URL(input);
    if (url.hostname === "pmc.ncbi.nlm.nih.gov") {
      assert.equal(url.searchParams.get("ids"), doi);
      assert.equal(url.searchParams.get("tool"), "metis");
      assert.equal(url.searchParams.get("email"), "metis@example.test");
      return Response.json({status: "ok", records: [{doi, pmcid, versions: [1, 2, 3, 4].map(version => ({
        pmcid: pmcid + "." + version, current: version === 2
      }))}]});
    }
    assert.equal(url.origin, "https://pmc-oa-opendata.s3.amazonaws.com");
    const metadata = url.pathname.match(/^\/metadata\/PMC10009416\.([1-4])\.json$/);
    if (metadata) {
      const version = Number(metadata[1]);
      return Response.json({pmcid, version, doi: version === 4 ? "10.5555/other" : doi, is_pmc_openaccess: true,
        license_code: version === 1 ? "CC BY-NC" : license, is_manuscript: true, is_retracted: true,
        pdf_url: version === 3 ? "s3://untrusted.example/mismatch.pdf?md5=" + checksum : file(version)});
    }
    assert.equal(url.pathname, `/${versionedId}/${versionedId}.pdf`);
    downloaded++;
    await onDownload?.();
    return new Response(content, {headers: {"content-length": content.length + ""}});
  }});
  const admission = uploadAdmission({library: {count: 1, bytes: pdf.length}, gateway: {count: 1, bytes: pdf.length}});
  const server = apiServer(id => id === scope ? context : null, {ready: library.ready, pmc, provider: null, discover: null, admission});
  const client = new Client({name: "pmc-test", version: "1"});
  t.after(async () => {
    await client.close();
    await server.shutdown();
    await library.close();
    await rm(root, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = origin + "/v1/libraries/" + scope;
  const route = "/items/" + item + "/pmc-pdfs";
  const call = (path, {token = owner, method = "GET", key = randomUUID(), body} = {}) => fetch(base + path, {
    method, body: JSON.stringify(body), headers: {authorization: "Bearer " + token, "idempotency-key": key, "content-type": "application/json"}
  });
  const selection = {doi, versionedId, checksum};
  const cmd = {method: "POST", key: randomUUID(), body: selection};

  assert.equal((await call(route, {token: capture.token})).status, 403);
  assert.equal((await call(route, {...cmd, token: reader.token})).status, 403);
  const lookup = await call(route, {token: reader.token});
  assert.equal(lookup.status, 200);
  const found = await lookup.json();
  assert.deepEqual(found, {doi, results: [{versionedId, checksum, license, manuscript: true, retracted: true,
    articleUrl: "https://pmc.ncbi.nlm.nih.gov/articles/" + versionedId + "/"}]});
  license = "TDM";
  assert.equal((await call(route, cmd)).status, 409);
  assert.equal(downloaded, 0);
  license = "CC BY";
  content = Buffer.concat([pdf, Buffer.from("changed content")]);
  assert.equal((await call(route, cmd)).status, 413);
  content = Buffer.from(pdf);
  content[content.length - 1] ^= 1;
  assert.equal((await call(route, cmd)).status, 409);
  assert.equal((await call("/blobs/" + sha256)).status, 404);
  content = pdf;
  onDownload = () => library.patch(item, randomUUID(), 1, {DOI: "10.5555/changed"});
  assert.equal((await call(route, cmd)).status, 409);
  assert.equal((await library.get(item)).data.attachments, undefined);
  onDownload = null;
  await library.patch(item, randomUUID(), 2, {DOI: doi});

  await client.connect(new StdioClientTransport({command: process.execPath,
    args: [fileURLToPath(new URL("../agents/stdio.mjs", import.meta.url))],
    env: {METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: scope, METIS_TOKEN: owner}}));
  const preview = await client.callTool({name: "find_pmc_pdfs", arguments: {itemId: item}});
  assert.deepEqual(preview.structuredContent, found);
  const attached = await client.callTool({name: "import_pmc_pdf", arguments: {itemId: item, ...selection, idempotencyKey: cmd.key}});
  const receipt = attached.structuredContent;
  assert.equal(receipt.attached, true);
  assert.equal(receipt.sha256, sha256);
  const stored = (await library.get(item)).data.attachments[0];
  assert.deepEqual(stored, {sha256, size: pdf.length, name: versionedId + ".pdf", contentType: "application/pdf",
    source: "pubmed-central", pmc: {...found.results[0], doi}});
  assert.deepEqual(Buffer.from(await (await call("/blobs/" + sha256)).arrayBuffer()), pdf);

  const roundTrips = fetched;
  available = false;
  assert.equal((await call("/research/policy", {method: "PUT", body: {inference: "disabled", externalDiscovery: false, dailyRequests: null}})).status, 200);
  assert.deepEqual(await (await call(route, cmd)).json(), receipt);
  assert.equal((await call(route, {...cmd, body: {...selection, checksum: "a".repeat(32)}})).status, 409);
  assert.equal((await call(route, {...cmd, key: randomUUID()})).status, 403);
  assert.equal((await call(route)).status, 403);
  assert.equal(fetched, roundTrips);
  assert.equal(admission.snapshot().count, 0);
});
