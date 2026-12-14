import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {desktopReferenceLinkUrl, readDesktopReferenceLink, readReferenceLink} from "../client/reference-links.mjs";

test("desktop link parsing accepts only a library, reference and an optional exact PDF page and server", () => {
  const link = {library: randomUUID(), reference: randomUUID(), attachment: "a".repeat(64), page: 2};
  const local = desktopReferenceLinkUrl(link);
  const hosted = {...link, origin: "https://library.example"};
  assert.deepEqual(readDesktopReferenceLink(local), link);
  assert.deepEqual(readDesktopReferenceLink(desktopReferenceLinkUrl(hosted)), hosted);
  assert.deepEqual(readReferenceLink(local), link);
  for (const invalid of [local.replace("//open", "//other"), local.replace("//open", "//name@open"), local + "#fragment",
    local + "&library=" + randomUUID(), local + "&token=example", local.replace("page=2", "page=0"),
    desktopReferenceLinkUrl({...link, origin: "http://library.example"}),
    desktopReferenceLinkUrl({...link, origin: "https://library.example/path"}),
    desktopReferenceLinkUrl({...link, origin: "https://example@library.example"})]) {
    assert.equal(readDesktopReferenceLink(invalid), null);
  }
});
