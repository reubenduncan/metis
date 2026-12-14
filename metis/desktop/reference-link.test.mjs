import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {desktopReferenceLinkUrl, readDesktopReferenceLink, readReferenceLink} from "../client/reference-links.mjs";

test("desktop and browser links preserve an exact annotation with its PDF page", () => {
  const link = {library: randomUUID(), reference: randomUUID(), attachment: "a".repeat(64), page: 2};
  const local = desktopReferenceLinkUrl(link);
  const hosted = {...link, origin: "https://library.example"};
  assert.deepEqual(readDesktopReferenceLink(local), link);
  assert.deepEqual(readDesktopReferenceLink(desktopReferenceLinkUrl(hosted)), hosted);
  assert.deepEqual(readReferenceLink(local), link);
  const annotation = randomUUID();
  const annotated = {...link, annotation};
  assert.deepEqual(readDesktopReferenceLink(desktopReferenceLinkUrl(annotated)), annotated);
  assert.deepEqual(readReferenceLink("https://library.example/#" + new URLSearchParams(annotated)), annotated);
  for (const invalid of [local.replace("//open", "//other"), local.replace("//open", "//name@open"), local + "#fragment",
    local + "&library=" + randomUUID(), local + "&token=example", local.replace("page=2", "page=0"), local + "&annotation=invalid",
    desktopReferenceLinkUrl({library: link.library, reference: link.reference, annotation}),
    desktopReferenceLinkUrl({...link, origin: "http://library.example"}),
    desktopReferenceLinkUrl({...link, origin: "https://library.example/path"}),
    desktopReferenceLinkUrl({...link, origin: "https://example@library.example"})]) {
    assert.equal(readDesktopReferenceLink(invalid), null);
  }
});
