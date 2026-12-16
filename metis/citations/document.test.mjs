import test from "node:test";
import assert from "node:assert/strict";
import {assembleDocument, splitDocument} from "./document.mjs";
import {encodeTransfer, decodeTransfer} from "./manifest.mjs";

test("copy and paste a citation across documents without duplicating source identity", () => {
  const doc = {version: 1, style: "apa", styleVersion: "test", locale: "en-US", localeVersion: "test",
    items: [{id: "one", type: "book", title: "One"}, {id: "two", type: "book", title: "Two"}],
    clusters: [{id: "first", references: [{id: "two"}, {id: "one", locator: "8"}]},
               {id: "again", references: [{id: "one", locator: "25"}], noteIndex: 3}]};
  const [first, again] = splitDocument(doc);
  assert.equal(decodeTransfer(again).items.length, 1);
  const {manifest, repaired} = assembleDocument([again, first, again], () => "pasted");
  assert.deepEqual(repaired, [2]);
  assert.deepEqual(manifest.clusters.map(c => c.id), ["again", "first", "pasted"]);
  assert.equal(manifest.clusters[2].noteIndex, 3);
  assert.equal(manifest.clusters[2].references[0].locator, "25");
  assert.equal(manifest.items.length, 2);
  assert.deepEqual(assembleDocument(splitDocument(manifest)).manifest, manifest);
  const stale = decodeTransfer(again);
  stale.items[0].title = "Another edition";
  assert.throws(() => assembleDocument([again, encodeTransfer(stale)]), /Conflicting snapshots/);
  assert.throws(() => assembleDocument([again, encodeTransfer({...stale, locale: "fr-FR"})]), /citation settings/);
});
