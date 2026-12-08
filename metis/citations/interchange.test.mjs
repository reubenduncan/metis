import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {conversionReport, interchangePage, parseInterchange} from "./interchange.mjs";

const firstId = "4bf7a5b4-ced0-4d61-818b-743a9ce95596";
const secondId = "5624aa02-8222-4129-8710-fa43cc019f76";

test("RIS reads Zotero files and preserves reference IDs and ordered creators", async () => {
  const zotero = await readFile(new URL("../../test/tests/data/book_and_child_note.ris", import.meta.url), "utf8");
  const original = parseInterchange("ris", zotero);
  assert.equal(original.items[0].title, "Parent");
  assert.ok(original.report.issues.some(issue => issue.fields?.includes("N1")));

  const ris = ["\uFEFFTY  - JOUR", "TI  - 2026  - Coastal field results", "  continued", "AU  - Dupont, Élise",
    "AU  - Field Society", "PY  - 2026", "DA  - 2026/03/02/", "SP  - 18", "EP  - 24", "DO  - 10.1000/shore",
    "ID  - " + firstId, "L1  - /private/report.pdf", "ER  - ", "TY  - BOOK"].join("\r\n");
  const {items: [item], report} = parseInterchange("ris", ris);
  assert.equal(item.id, firstId);
  assert.equal(item.title, "2026  - Coastal field results continued");
  assert.deepEqual(item.author, [{family: "Dupont", given: "Élise"}, {literal: "Field Society"}]);
  assert.equal(item.page, "18-24");
  assert.equal(item.DOI, "10.1000/shore");
  assert.deepEqual(report.issues, [{record: 1, kind: "fields-omitted", fields: ["L1"]},
    {record: 2, kind: "missing-end-marker"}, {record: 2, kind: "invalid-reference"}]);

  const exported = conversionReport();
  const text = interchangePage("ris", [{...item, "citation-key": "Coast2026"}], exported);
  assert.match(text, /SP {2}- 18\r\n/);
  assert.match(text, /EP {2}- 24\r\n/);
  assert.doesNotMatch(text, /private/);
  assert.deepEqual(parseInterchange("ris", text).items, [item]);
  assert.deepEqual(exported.issues, [{record: 1, kind: "fields-changed", fields: ["citation-key"]}]);
});

test("BibTeX resolves macros and cross-references and preserves UUIDs when a key repeats across pages", () => {
  const input = `@string{shore = "Coastal "}
@inproceedings{Coast.2026:methods, title=shore # "{LiDAR} study", crossref={volume},
  author={{Field Society} and García, Ada}, pages={18--24}, date={2026-03-02}, comments={internal}}
@proceedings{volume, title={Survey Workshop}, year={2026}}`;
  const {items: [item], report} = parseInterchange("bibtex", input);
  assert.equal(item.title, "Coastal LiDAR study");
  assert.equal(item["container-title"], "Survey Workshop");
  assert.deepEqual(item.author, [{literal: "Field Society"}, {family: "García", given: "Ada"}]);
  assert.equal(item["citation-key"], "Coast.2026:methods");
  assert.ok(report.issues.some(issue => issue.fields?.includes("comments")));

  const reportOut = conversionReport(), keys = new Set();
  const text = interchangePage("bibtex", [{...item, id: firstId}], reportOut, keys) +
    interchangePage("bibtex", [{...item, id: secondId, "citation-key": "coast.2026:methods"}], reportOut, keys);
  assert.match(text, /\{Coast\.2026:methods,/);
  assert.ok(text.includes("{metis-" + secondId + ","));
  const restored = parseInterchange("bibtex", text).items;
  assert.deepEqual(restored.map(reference => reference.id), [firstId, secondId]);
  assert.deepEqual(restored.map(reference => reference["citation-key"]), ["Coast.2026:methods", "coast.2026:methods"]);
  assert.deepEqual(restored[0].author, item.author);
  assert.deepEqual(restored[0].issued, {"date-parts": [[2026, 3, 2]]});
  assert.ok(reportOut.issues.some(({record, kind}) => record === 2 && kind === "citation-key-changed"));

  const ambiguous = parseInterchange("bibtex", input + "\n@proceedings{volume, title={Unrelated Workshop}}");
  assert.equal(ambiguous.items[0]["container-title"], undefined);
  assert.deepEqual(ambiguous.report.issues[0], {record: 1, kind: "unresolved-cross-reference", fields: ["crossref"]});
});
