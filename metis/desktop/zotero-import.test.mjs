import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {zoteroImport} from "./zotero-import.mjs";

test("cancelling a Zotero import preserves its identity and releases the import slot", {timeout: 10000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-zotero-import-"));
  t.after(() => rm(profile, {recursive: true, force: true}));
  const fixture = join(profile, "importer.mjs");
  // This fixture stands in for the child process during cancellation only.
  await writeFile(fixture, `
    const args = process.argv.slice(2);
    if (args.includes("--list-libraries")) console.log('{"libraries":[{"id":1,"type":"user"}]}');
    else if (args.includes("--dry-run")) {
      if (process.env.METIS_TOKEN) throw new Error("The preview received a write token");
      console.log('{"accepted":0,"ready":1,"skipped":0,"failed":0}');
    } else {
      console.log('{"progress":25}');
      setInterval(() => {}, 1000);
    }
  `);
  let importer = zoteroImport(profile, process.execPath);
  const {origin} = await importer.select(fixture);
  const options = {origin, library: 1, mappings: []};
  const credentials = [randomUUID(), randomUUID(), "http://127.0.0.1:8091"];
  await assert.rejects(importer.run({...options, linkedRoot: profile}, ...credentials), /Choose the attachment folders/);
  const started = Promise.withResolvers();
  const inProgress = importer.run(options, ...credentials, scanned => started.resolve(scanned));
  try {
    assert.equal(await started.promise, 25);
    await assert.rejects(importer.run(options, ...credentials), /Choose a Zotero library/);
  } finally { importer.cancel(); }
  assert.equal((await inProgress).cancelled, true);
  assert.equal((await importer.run({...options, dryRun: true}, ...credentials)).ready, 1);
  importer = zoteroImport(profile, process.execPath);
  assert.equal((await importer.select(fixture)).origin, origin);
});
