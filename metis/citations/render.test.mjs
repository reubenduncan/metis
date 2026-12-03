import test from "node:test";
import assert from "node:assert/strict";
import {catalog, render, styleVersion, localeVersion} from "./render.mjs";
import {decodeTransfer, encodeTransfer} from "./manifest.mjs";

test("a fresh process renders a document using only its transfer marker and bundled CSL data", () => {
  assert.ok(catalog().styles.includes("apa"));
  const doc = {version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
    items: [{id: "a", type: "book", title: "Coastal ecology", author: [{family: "Taylor", given: "A."}],
      issued: {"date-parts": [[2024]]}, publisher: "Test Press"}],
    clusters: [{id: "first", references: [{id: "a", locator: "12", label: "page"}]},
               {id: "second", references: [{id: "a", locator: "35", label: "page"}]}]};
  const output = render(decodeTransfer(encodeTransfer(doc)));
  assert.deepEqual(output.citations.map(row => row.id), ["first", "second"]);
  assert.match(output.citations[0].text, /Taylor.*2024.*12/);
  assert.match(output.citations[1].text, /Taylor.*2024.*35/);
  assert.equal(output.bibliography.length, 1);
  assert.match(output.bibliography[0], /Taylor.*2024.*Coastal ecology.*Test Press/);
  assert.throws(() => render({...doc, styleVersion: "missing"}), /unavailable/);
  assert.throws(() => render({...doc, style: "../secrets"}), /Unknown style/);
});

test("citation rendering preserves both endpoints of a date range with different precision", () => {
  const issued = {"date-parts": [[2020, 2, 29], [2021]]};
  const doc = {version: 1, style: "apa", locale: "en-US", styleVersion, localeVersion,
    items: [{id: "a", type: "book", title: "Dated source", issued}],
    clusters: [{id: "one", references: [{id: "a"}]}]};
  const loaded = decodeTransfer(encodeTransfer(doc));
  assert.match(render(loaded).bibliography[0], /2020-02-29–2021/);
  assert.deepEqual(loaded.items[0].issued, issued);
});
