import assert from "node:assert/strict";
import test from "node:test";
import {retrievePassages} from "./research-retrieval.mjs";

const page = (page, text, method = "pdf-text") => ({page, text, method});

test("paper-wide lexical ranking keeps rare evidence, accents, and text across chunk boundaries", async () => {
  const quote = "The Müller calibration places the fiducial marker at 37.4 mm";
  const text = "some unrelated notes ".repeat(57) + "🎯 " + quote + " while the survey continues. ".repeat(70);
  const pages = Array.from({length: 24}, (_, index) => page(index + 1, "The survey described a marker used in standard calibration."));
  pages.push(page(25, text, "ocr"));
  const {method, sources: [selected]} = await retrievePassages([pages], {mode: "find", question: "What was the Muller fiducial calibration?"});
  assert.equal(method, "lexical");
  assert.equal(selected.length, 16);
  assert.equal(selected[0].page, 25);
  const evidence = selected.find(passage => passage.text.includes(quote));
  assert.equal(evidence.method, "ocr");
  assert.ok(evidence.start > 0);
  assert.equal(evidence.text, text.slice(evidence.start, evidence.start + evidence.text.length));
  assert.ok(selected.every(passage => passage.text.length <= 1200 && passage.text.isWellFormed()));
});

test("summary coverage reaches the end of long documents and reuses unused slots from short sources", async () => {
  const pages = Array.from({length: 120}, (_, index) => page(index + 1, "Section " + index));
  const {sources: [long, short, empty]} = await retrievePassages([pages, [page(7, "Short source")], []], {mode: "summarise"});
  assert.equal(long.length, 15);
  assert.equal(short.length, 1);
  assert.deepEqual(empty, []);
  assert.equal(long[0].page, 1);
  assert.equal(long.at(-1).page, 120);
  assert.ok(long.some(passage => passage.page >= 55 && passage.page <= 65));
  const {sources: [metadata]} = await retrievePassages([pages], {mode: "parse", question: "Section 119"});
  assert.deepEqual(metadata.slice(0, 2).map(passage => passage.page), [1, 2]);
});

test("semantic reranking can supply paraphrased evidence within the fixed shortlist and context budgets", async () => {
  const from = (size, label) => Array.from({length: size}, (_, index) => page(index + 1, label + " " + index));
  const short = from(24, "Neutral notes");
  const citation = "Customers stopped renewing their subscriptions once prices increased.";
  short[18] = page(19, citation);
  const question = "What caused client churn?";
  let inputs;
  const {method, embeddingModel, sources: [first, second]} = await retrievePassages([short, from(200, "Other notes")], {
    mode: "find", question,
    async embed(query, passages) {
      assert.equal(query, question);
      inputs = passages;
      return {model: "fixture", scores: passages.map(text => Number(text === citation))};
    }
  });
  assert.equal(inputs.length, 64);
  assert.equal(method, "hybrid");
  assert.equal(embeddingModel, "fixture");
  assert.equal(first[0].page, 19);
  assert.equal(first.length, 8);
  assert.equal(second.length, 8);
});

test("cancelling a long lexical retrieval interrupts it before embedding", async () => {
  const controller = new AbortController();
  const pages = Array.from({length: 150}, (_, index) => page(index + 1, "The underlying calibration records support the research survey."));
  setImmediate(() => controller.abort());
  await assert.rejects(retrievePassages([pages], {mode: "find", question: "calibration", signal: controller.signal,
    embed: () => assert.fail("Cancelled work reached the embedding provider")}), {name: "AbortError"});
});
