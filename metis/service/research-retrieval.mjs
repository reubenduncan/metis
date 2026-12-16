import {setImmediate as yieldToIo} from "node:timers/promises";

const contextLimit = 16;
const semanticLimit = 64;
const passageSize = 1200;
const overlap = 180;
const stopWords = new Set("a an and are as at be been but by can could did do does for from had has have how in into is it its may of on or our should than that the their them there these they this those to up use was were what when where which who why will with would you".split(" "));
const wordSegmenter = new Intl.Segmenter("und", {granularity: "word"});

function* words(text) {
  const normalized = text.normalize("NFKD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC").toLowerCase();
  for (const {segment, isWordLike} of wordSegmenter.segment(normalized)) {
    if (isWordLike && !stopWords.has(segment)) yield segment;
  }
}

function boundary(text, position) {
  const code = text.charCodeAt(position);
  return code >= 0xdc00 && code <= 0xdfff ? position - 1 : position;
}

function passagesFrom(pages) {
  const passages = [];
  for (const {page, text, method} of pages) {
    let start = 0;
    while (start < text.length) {
      let end = boundary(text, Math.min(start + passageSize, text.length));
      if (end < text.length) {
        const space = text.lastIndexOf(" ", end);
        if (space > end - overlap) end = space;
      }
      const snippet = text.slice(start, end);
      if (snippet.trim()) passages.push({page, start, text: snippet, method});
      if (end === text.length) break;
      start = boundary(text, end - overlap);
    }
  }
  return passages;
}

function allocate(sizes, limit) {
  const budgets = sizes.map(() => 0);
  let remaining = Math.min(limit, sizes.reduce((sum, size) => sum + size, 0));
  while (remaining) {
    for (const [index, size] of sizes.entries()) {
      if (budgets[index] >= size) continue;
      budgets[index]++;
      if (--remaining === 0) break;
    }
  }
  return budgets;
}

function spaced(entries, count) {
  if (count >= entries.length) return entries;
  if (count <= 0) return [];
  if (count === 1) return entries.slice(0, 1);
  return Array.from({length: count}, (_, index) => entries[Math.round(index * (entries.length - 1) / (count - 1))]);
}

function spread(passages, count, picked = new Set()) {
  const usedPages = new Set(Array.from(picked, passage => passage.page));
  const firstByPage = new Map();
  for (const passage of passages) {
    if (!usedPages.has(passage.page) && !firstByPage.has(passage.page)) firstByPage.set(passage.page, passage);
  }
  const selected = spaced([...firstByPage.values()], count);
  const remaining = count - selected.length;
  if (remaining <= 0) return selected;
  const alreadySelected = new Set([...picked, ...selected]);
  return [...selected, ...spaced(passages.filter(passage => !alreadySelected.has(passage)), remaining)];
}

async function lexicalRank(passages, terms, signal) {
  if (!passages.length || !terms.size) return [];
  const documentFrequency = new Map();
  let totalLength = 0;
  const counted = [];
  for (const [index, passage] of passages.entries()) {
    if (index && index % 64 === 0) await yieldToIo(undefined, {signal});
    const matches = new Map();
    let length = 0;
    for (const term of words(passage.text)) {
      length++;
      if (terms.has(term)) matches.set(term, (matches.get(term) ?? 0) + 1);
    }
    totalLength += length;
    for (const term of matches.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    counted.push({passage, matches, length});
  }
  const averageLength = totalLength / passages.length || 1;
  const importance = new Map(Array.from(documentFrequency, ([term, count]) =>
    [term, Math.log1p((passages.length - count + 0.5) / (count + 0.5))]));
  return counted.flatMap(({passage, matches, length}) => {
    if (!matches.size) return [];
    const norm = 1.2 * (0.25 + 0.75 * length / averageLength);
    let score = 0;
    for (const [term, frequency] of matches) score += importance.get(term) * (frequency * 2.2) / (frequency + norm);
    return [{passage, score}];
  }).sort((a, b) => b.score - a.score);
}

function rankWithEmbeddings(lexical, scored) {
  if (!scored.length) return lexical;
  const combined = new Map();
  for (const ranks of [lexical, scored.sort((a, b) => b.score - a.score)]) {
    ranks.forEach(({passage}, index) => combined.set(passage, (combined.get(passage) ?? 0) + 1 / (10 + index + 1)));
  }
  return Array.from(combined, ([passage, score]) => ({passage, score})).sort((a, b) => b.score - a.score);
}

function pick(passages, ranked, budget, mode) {
  const picked = new Set();
  if (mode === "parse" && budget) {
    picked.add(passages[0]);
    const nextPage = passages.find(item => item.page !== passages[0].page);
    if (budget > 1 && nextPage) picked.add(nextPage);
  }
  for (const {passage} of ranked) {
    if (picked.size >= budget) break;
    picked.add(passage);
  }
  return [...picked, ...spread(passages, budget - picked.size, picked)];
}

export async function retrievePassages(sources, {mode, question, embed, signal}) {
  signal?.throwIfAborted();
  const terms = new Set(words(question ?? ""));
  const documents = sources.map(passagesFrom);
  const sizes = documents.map(document => document.length);
  const budgets = allocate(sizes, contextLimit);
  const lexical = [];
  for (const [index, document] of documents.entries()) {
    if (index) await yieldToIo(undefined, {signal});
    lexical.push(await lexicalRank(document, terms, signal));
  }
  let semantic;
  if (embed && question?.trim() && mode !== "parse" && sizes.some((size, index) => size > budgets[index])) {
    const candidates = allocate(sizes, semanticLimit).map((limit, index) => {
      const shortlist = new Set(lexical[index].slice(0, Math.ceil(limit / 2)).map(entry => entry.passage));
      return [...shortlist, ...spread(documents[index], limit - shortlist.size, shortlist)];
    });
    const result = await embed(question, candidates.flat().map(passage => passage.text));
    if (result) {
      let offset = 0;
      semantic = {model: result.model, ranked: candidates.map(list => list.map(passage => ({passage, score: result.scores[offset++]})))};
    }
  }
  return {method: semantic ? "hybrid" : "lexical", ...(semantic && {embeddingModel: semantic.model}),
    sources: documents.map((document, index) => pick(document,
      rankWithEmbeddings(lexical[index], semantic?.ranked[index] ?? []), budgets[index], mode))};
}
