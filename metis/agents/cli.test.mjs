import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {openLibrary} from "../service/library.mjs";
import {api} from "../service/server.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const pdf = fileURLToPath(new URL("../../test/tests/data/wonderland_short.pdf", import.meta.url));

test("the CLI imports a DOI and PDF, retries writes, demonstrates credential scope and renders a portable citation", {timeout: 30000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "metis-cli-"));
  const [libraryId, owner, captureKey, editKey] = Array.from({length: 4}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, libraryId);
  const server = api(library, libraryId, owner, directory, null, async params => ({source: "crossref", results: [{
    data: {type: "book", title: "Waterway survey", DOI: params.get("doi"), author: [{family: "Rivera"}]},
    evidence: {provider: "Crossref", url: "https://example.org/waterways"}
  }]}));
  const attachmentLengths = [];
  server.prependListener("request", req => {
    if (req.method === "PUT" && /\/capture\/[^/]+\/pdf\//.test(req.url)) attachmentLengths.push(req.headers["content-length"]);
  });
  t.after(async () => {
    await server.shutdown();
    await library.close();
    await rm(directory, {recursive: true, force: true});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const editor = await library.members.issue({name: "CLI editor", role: "editor"});
  const reader = await library.members.issue({name: "CLI reader", role: "reader"});

  function call(token, operation, ...args) {
    return exec(process.execPath, [cli, operation, ...args], {env: {...process.env,
      METIS_API_ORIGIN: origin, METIS_LIBRARY_ID: libraryId, METIS_TOKEN: token}});
  }
  async function json(token, operation, ...args) { return JSON.parse((await call(token, operation, ...args)).stdout); }
  async function body(name, data) {
    const path = join(directory, name + ".json");
    await writeFile(path, JSON.stringify(data));
    return ["--json", path];
  }
  const doi = "10.5200/metis-cli";
  const discovered = await json(reader.token, "discoverReferences", "--query", "doi=" + doi);
  const captureArgs = ["--header", "Idempotency-Key=" + captureKey, ...await body("capture", discovered.results[0].data)];
  const captured = await json(editor.token, "captureReference", ...captureArgs);
  assert.deepEqual(await json(editor.token, "captureReference", ...captureArgs), captured);
  const bytes = await readFile(pdf);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const item = ["--path", "id=" + captured.id], digest = ["--path", "sha256=" + sha256];
  const attached = await json(editor.token, "attachCapturedPdf", "--path", "receiptId=" + captureKey,
    ...digest, "--header", "Idempotency-Key=" + randomUUID(), "--input", pdf);
  assert.equal(attached.sha256, sha256);
  assert.deepEqual(attachmentLengths, [String(bytes.length)]);
  const downloaded = join(directory, "verified.pdf");
  await call(reader.token, "downloadBlob", ...digest, "--output", downloaded);
  assert.deepEqual(await readFile(downloaded), bytes);
  assert.equal((await json(reader.token, "inspectBlob", ...digest)).status, 200);

  const data = await json(reader.token, "getItem", ...item);
  const update = ["--header", "Idempotency-Key=" + editKey, ...await body("patch", {
    baseRevision: data.revision, fields: {title: "Reviewed waterway survey"}
  })];
  await assert.rejects(call(reader.token, "patchItemFields", ...item, ...update), error => JSON.parse(error.stderr).status === 403);
  const revision = await json(editor.token, "patchItemFields", ...item, ...update);
  assert.deepEqual(await json(editor.token, "patchItemFields", ...item, ...update), revision);
  const catalog = await json(reader.token, "listStyles");
  const transfer = await json(reader.token, "exportCitations", ...await body("citation", {
    version: 1, style: "apa", locale: "en-US", styleVersion: catalog.styleVersion, localeVersion: catalog.localeVersion,
    clusters: [{id: "survey", references: [{id: captured.id, locator: "5"}]}]
  }));
  assert.match(transfer.marker, /^\[\[METIS-CITES\//);
  const rendered = await json(reader.token, "renderCitations", ...await body("marker", transfer));
  assert.match(rendered.bibliography[0], /Reviewed waterway survey/);
  assert.match(rendered.citations[0].text, /Rivera.*5/);
  await assert.rejects(call(editor.token, "getItem", "--path", "id=.."), error => /Invalid --path/.test(error.stderr));
});
