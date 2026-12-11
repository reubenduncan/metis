import {readFile} from "node:fs/promises";
import {embeddingSimilarity} from "../service/research-embeddings.mjs";
import {retrievePassages} from "../service/research-retrieval.mjs";

const path = process.argv[2];
if (!path) throw new Error("Pass the path to the QASPER v0.3 test JSON");
const papers = Object.values(JSON.parse(await readFile(path, "utf8")));
const normalize = text => text.trim().replace(/\s+/gu, " ");
const [embeddingEndpoint, embeddingModel] = process.argv.slice(3);
let embed, embeddingCalls = 0, embeddingFailures = 0;
if (embeddingEndpoint || embeddingModel) {
  const url = URL.parse(embeddingEndpoint);
  if (!embeddingModel || !url || !["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Pass the loopback embeddings endpoint and model after the QASPER path");
  }
  embed = async (question, passages) => {
    embeddingCalls++;
    const result = await embeddingSimilarity({url, model: embeddingModel}, question, passages, new AbortController().signal);
    if (!result) embeddingFailures++;
    return result;
  };
}

function previousSelection(pages, question) {
  const terms = new Set(question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const candidates = [];
  for (const {page, text} of pages) {
    for (let start = 0; start < text.length; start += 1200) {
      const snippet = text.slice(start, start + 1200);
      const words = new Set(snippet.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
      candidates.push({page, text: snippet, score: [...terms].filter(term => words.has(term)).length});
    }
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 16);
}

function record(metrics, matches, passages, elapsed) {
  const pages = new Set(passages.map(passage => passage.page));
  const recall = Math.max(...matches.map(evidence => evidence.filter(pageIds => pageIds.some(page => pages.has(page))).length / evidence.length));
  metrics.recall += recall;
  metrics.any += Number(recall > 0);
  metrics.all += Number(recall === 1);
  metrics.characters += passages.reduce((sum, passage) => sum + passage.text.length, 0);
  metrics.timings.push(elapsed);
}

const metrics = () => ({recall: 0, any: 0, all: 0, characters: 0, timings: []});
const baseline = metrics(), lexical = metrics(), hybrid = metrics();
let questions = 0;
for (const paper of papers) {
  const paragraphs = [paper.abstract, ...paper.full_text.flatMap(section => section.paragraphs)].filter(Boolean);
  const pages = paragraphs.map((text, index) => ({page: index + 1, text, method: "pdf-text"}));
  const positions = new Map();
  for (const {text, page} of pages) {
    const normalized = normalize(text);
    if (!positions.has(normalized)) positions.set(normalized, []);
    positions.get(normalized).push(page);
  }
  for (const {question, answers} of paper.qas) {
    const annotations = answers.map(({answer}) => !answer.unanswerable && answer.evidence.map(text => positions.get(normalize(text))))
      .filter(evidence => evidence?.length && evidence.every(Boolean));
    if (!annotations.length) continue;
    questions++;
    let start = performance.now();
    const original = previousSelection(pages, question);
    record(baseline, annotations, original, performance.now() - start);
    start = performance.now();
    const {sources: [selected]} = await retrievePassages([pages], {mode: "find", question});
    record(lexical, annotations, selected, performance.now() - start);
    if (embed) {
      start = performance.now();
      const {sources: [ranked]} = await retrievePassages([pages], {mode: "find", question, embed});
      record(hybrid, annotations, ranked, performance.now() - start);
    }
  }
}

if (!questions) throw new Error("No questions have fully mappable text evidence");
function report(metrics) {
  const average = key => Number((metrics[key] / questions).toFixed(3));
  const ordered = metrics.timings.sort((a, b) => a - b);
  return {meanEvidenceRecall: average("recall"), anyEvidence: average("any"), allEvidence: average("all"),
    meanContextCharacters: Math.round(metrics.characters / questions), p95Ms: Number(ordered[Math.ceil(questions * 0.95) - 1].toFixed(2))};
}
console.log(JSON.stringify({papers: papers.length, questions, original: report(baseline), lexical: report(lexical),
  ...(embed && {hybrid: {...report(hybrid), embeddingModel, embeddingCalls, embeddingFailures}})}, null, 2));
if (lexical.recall < baseline.recall || embeddingFailures) process.exitCode = 1;
