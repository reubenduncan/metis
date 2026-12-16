import { portableManifest, encodeTransfer, decodeTransfer } from "./manifest.mjs";

function equal(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("unexpected value: " + JSON.stringify(actual));
}
function rejects(operation, reason) {
  try { operation(); } catch (error) {
    if (error.message.includes(reason)) return;
    throw error;
  }
  throw new Error("expected rejection: " + reason);
}

const paper = {id: "source-1", type: "article-journal", title: "Γνώση & 知識 📄",
  author: [{family: "García", given: "A."}, {literal: "Research Group"}],
  issued: {"date-parts": [[2024, 6]]}, DOI: "10.0000/example"};
const book = {id: "source-2", type: "book", title: "Methods"};
const manifest = {version: 1, style: "apa", styleVersion: "fixture-1", locale: "en-GB",
  localeVersion: "fixture-1", items: [paper, book], clusters: [
    {id: "occurrence-A", references: [{id: book.id}, {id: paper.id, locator: "8–9", label: "page"}]},
    {id: "occurrence-B", references: [{id: paper.id, locator: "47", prefix: "see", suffix: " esp.", "suppress-author": true}]}
  ]};

const transfer = encodeTransfer(manifest);
equal(decodeTransfer(transfer), portableManifest(manifest));
equal(decodeTransfer(transfer).clusters, manifest.clusters);
equal(decodeTransfer(transfer).items[0].author, paper.author);
equal(/^[\x20-\x7e]+$/.test(transfer), true);
const local = {...paper, note: "private", attachments: ["/home/private.pdf"]};
const filtered = decodeTransfer(encodeTransfer({...manifest, items: [local, book]}));
equal(filtered.items[0].note, undefined);
equal(filtered.items[0].attachments, undefined);
const detached = portableManifest(manifest);
detached.items[0].author[0].family = "Changed";
detached.items[0].issued["date-parts"][0][0] = 1900;
equal(paper.author[0].family, "García");
equal(paper.issued["date-parts"][0][0], 2024);
rejects(() => encodeTransfer({...manifest, version: 2}), "unsupported");
rejects(() => encodeTransfer({...manifest, items: [paper, paper]}), "duplicate item");
rejects(() => encodeTransfer({...manifest, items: [paper]}), "missing item");
rejects(() => encodeTransfer({...manifest, clusters: [manifest.clusters[0], manifest.clusters[0]]}), "duplicate occurrence");
rejects(() => decodeTransfer(transfer.slice(0, -1)), "invalid citation marker");
rejects(() => decodeTransfer("[[METIS-CITES/1/%XX]]"), "URI");
rejects(() => encodeTransfer({...manifest, items: [{...paper, title: "a".repeat(2_000_000)}, book]}), "transfer limit");
