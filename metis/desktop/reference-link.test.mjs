import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {desktopReferenceLinkUrl, readDesktopReferenceLink, readReferenceLink, referenceLinkUrl} from "../client/reference-links.mjs";
import {copyReferenceIdentifiers} from "../citations/reference-identifiers.mjs";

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

test("portable links round-trip identifiers without other reference metadata", async () => {
  const origin = "https://library.example", library = randomUUID(), reference = randomUUID();
  const identifiers = await copyReferenceIdentifiers({type: "book", DOI: "https://doi.org/10.5100/%C3%96versikt",
    ISBN: "ISBN-10 0-306-40615-2; 080442957X", URL: "https://private.example/?token=hidden", title: "Private title"});
  assert.deepEqual(identifiers, {doi: "10.5100/översikt", isbn: "9780306406157,9780804429573"});
  const link = {library, reference, ...identifiers};
  assert.deepEqual(readReferenceLink(referenceLinkUrl(origin, link)), link);
  assert.deepEqual(readDesktopReferenceLink(desktopReferenceLinkUrl({...link, origin})), {...link, origin});
  assert.equal(readReferenceLink(referenceLinkUrl(origin, {...link, isbn: "9780306406158"})), null);
  assert.equal(readDesktopReferenceLink(desktopReferenceLinkUrl({...link, doi: "invalid"})), null);
  assert.deepEqual(await copyReferenceIdentifiers({type: "chapter", ISBN: "0306406152"}), {});
  const longDoi = "10.5100/" + "文".repeat(492);
  const longLink = {library, reference, ...await copyReferenceIdentifiers({type: "article", DOI: longDoi})};
  assert.equal(readReferenceLink(referenceLinkUrl(origin, longLink)).doi, longDoi);
  const web = {library, reference, ...await copyReferenceIdentifiers({type: "webpage", URL: "https://private.example/?token=hidden#part"})};
  const url = desktopReferenceLinkUrl(web);
  assert.match(web.urlDigest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(url, /private\.example|token|hidden/);
  assert.deepEqual(readDesktopReferenceLink(url), web);
  assert.equal(readDesktopReferenceLink(desktopReferenceLinkUrl({...web, doi: link.doi})), null);
});
