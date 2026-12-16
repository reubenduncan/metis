import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {libraryContext} from "./context.mjs";
import {openLibrary} from "./library.mjs";
import {tokenDigest} from "./members.mjs";
import {apiServer} from "./server.mjs";

test("metadata approvals are scoped to verified findings and merge with unrelated edits", async t => {
  const [scope, token, first, second, jobId] = Array.from({length: 5}, randomUUID);
  const library = await openLibrary(process.env.DATABASE_URL, scope);
  t.after(() => library.close());
  const server = apiServer(id => id === scope ? libraryContext(library, scope, tokenDigest(token), "/unused") : null, {
    ready: async () => true, provider: null, discover: null, translate: null
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  const reader = await library.members.issue({name: "Reader", role: "reader"});
  const editor = await library.members.issue({name: "Metadata editor", role: "editor"});
  const request = (path, {body, key = randomUUID(), credential = token} = {}) =>
    fetch("http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": key}
    });
  const path = "/items/" + first + "/metadata-approval";
  const a = {itemId: first, sha256: "a".repeat(64)}, b = {itemId: second, sha256: "b".repeat(64)};
  const evidence = (source, quote) => ({...source, page: 1, start: 0, end: quote.length, quote, method: "pdf-text"});
  await library.put(first, randomUUID(), 0, {type: "book", title: "Catalogue title", attachments: [{sha256: a.sha256}]});
  await library.put(second, randomUUID(), 0, {type: "report", title: "Other reference", attachments: [{sha256: b.sha256}]});
  await library.jobs.submit(jobId, {mode: "parse", sources: [a, b]});
  const approve = (findings, baseRevision = 1, options = {}) => request(path, {
    body: {baseRevision, jobId, findings}, credential: editor.token, ...options
  });
  assert.equal((await approve([0])).status, 422);
  const claim = await library.jobs.claim();
  assert.equal(claim.id, jobId);
  const author = [{family: "Pérez", given: "Ana"}];
  const firstQuote = evidence(a, "Collected river surveys"), secondQuote = evidence(b, "Central Archive Press");
  await library.jobs.finish(claim, {findings: [
    {field: "title", claim: "Collected river surveys", evidence: [firstQuote]},
    {field: "author", claim: "Ana Pérez", value: [...author], evidence: [firstQuote]},
    {field: "title", claim: "River surveys", evidence: [firstQuote]},
    {field: "attachments", claim: "Replace the attachment", value: [], evidence: [firstQuote]},
    {field: "publisher", claim: "Central Archive Press", evidence: [firstQuote, secondQuote]},
    {field: "publisher", claim: "Central Archive Press", evidence: [secondQuote]},
    {field: "doi", claim: "Unknown identifier", value: "no DOI", evidence: [firstQuote]},
    {field: "issued", claim: "Publication date", value: "2016-02-29", evidence: [firstQuote]},
    {field: "publisher", claim: "Unattached PDF", evidence: [evidence({itemId: first, sha256: b.sha256}, "Unattached PDF")]}
  ]});
  const job = await (await request("/jobs/" + jobId, {credential: reader.token})).json();
  assert.deepEqual(job.result.metadataProposals, [
    {index: 0, itemId: first, field: "title", value: "Collected river surveys"},
    {index: 1, itemId: first, field: "author", value: author},
    {index: 2, itemId: first, field: "title", value: "River surveys"},
    {index: 5, itemId: second, field: "publisher", value: "Central Archive Press"},
    {index: 7, itemId: first, field: "issued", value: {"date-parts": [[2016, 2, 29]]}}
  ]);
  assert.equal((await approve([1], 1, {credential: reader.token})).status, 403);
  for (const rejected of [[3], [4], [5], [6], [8]]) assert.equal((await approve(rejected)).status, 422);
  assert.equal((await approve([0, 2])).status, 400);
  assert.equal((await approve([0, 0])).status, 400);
  const local = await library.patch(first, randomUUID(), 1, {title: "Edited by the library"});
  const stale = await approve([0]);
  assert.equal(stale.status, 409);
  assert.deepEqual((await stale.json()).details.fields,
    [{field: "title", remote: "Edited by the library", proposed: "Collected river surveys"}]);

  const key = randomUUID();
  const applied = await approve([7, 1], 1, {key});
  assert.equal(applied.status, 200);
  const receipt = await applied.json();
  assert.deepEqual(receipt, {id: first, revision: 3, cursor: String(BigInt(local.cursor) + 1n),
    metadataApproval: {jobId, findings: [1, 7]}});
  assert.deepEqual(await (await approve([1, 7], 1, {key})).json(), receipt);
  assert.equal((await approve([0], 3, {key})).status, 409);
  assert.deepEqual((await library.get(first)).data, {id: first, type: "book", title: "Edited by the library",
    attachments: [{sha256: a.sha256}], author, issued: {"date-parts": [[2016, 2, 29]]}});
  assert.deepEqual((await library.list(null, "perez", {mode: "metadata"})).items.map(item => item.id), [first]);
  assert.deepEqual(await (await request("/audit?after=" + local.cursor)).json(),
    {changes: [{...receipt, actor: editor.id}]});
});
