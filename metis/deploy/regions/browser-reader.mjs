import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {rangedPdf, secondPageRange} from "../../fixtures/ranged-pdf.mjs";
import {buildRevisionHeader} from "../../service/build-revision.mjs";
import {regionHeader} from "./read-continuity.mjs";

export async function browserReaderProbe({edge, library, credential, request, waitForIndex, region, buildRevision}) {
  const item = randomUUID();
  const itemPath = "/items/" + item;
  const title = "Browser failover reference " + item;
  const filename = "Failover.pdf";
  const comment = "Annotation on the second page before failover";
  const pdf = Buffer.concat([rangedPdf(), Buffer.from("\n% " + item + "\n")]);
  const attachment = createHash("sha256").update(pdf).digest("hex");
  const blob = edge + "/v1/libraries/" + library + "/blobs/" + attachment;

  async function seed(path, body, status, upload) {
    const response = await request(edge, path, {method: "PUT", body, key: randomUUID(), ...upload});
    if (!response.ok || response.headers.get(regionHeader) !== region) await response.body?.cancel();
    assert.equal(response.status, status, "Could not seed the browser failover fixture at " + path);
    assert.equal(response.headers.get(regionHeader), region);
    return response.json();
  }
  await seed(itemPath, {baseRevision: 0, data: {type: "report", title}}, 200);
  let {cursor} = await seed(itemPath + "/pdf/" + attachment, pdf, 201, {media: "application/pdf", filename});
  await seed(itemPath + "/annotations/" + randomUUID(), {attachment, kind: "page-note", page: 2, baseRevision: 0, comment}, 200);
  // Let the fixture's indexing finish before the change-feed probe takes its checkpoint.
  await waitForIndex(async () => {
    const response = await request(edge, "/changes?after=" + cursor, {credential});
    if (!response.ok || response.headers.get(regionHeader) !== region) await response.body?.cancel();
    assert.equal(response.status, 200, "Could not read the browser fixture's indexing progress");
    assert.equal(response.headers.get(regionHeader), region);
    const {changes} = await response.json();
    cursor = changes.at(-1)?.cursor ?? cursor;
    return changes.some(change => change.kind === "pdf-index" &&
      change.attachments.some(source => source.itemId === item && source.sha256 === attachment));
  });

  const browser = await chromium.launch();
  function checkRanges(responses, expectedRegion) {
    const ranges = responses.filter(({status}) => status === 206);
    assert.ok(ranges.length, "The browser did not get a partial PDF response");
    for (const {region, revision} of ranges) {
      assert.equal(region, expectedRegion, "The browser PDF range used the wrong gateway");
      if (buildRevision) assert.equal(revision, buildRevision, "A gateway served a browser PDF range from a different build");
    }
    return ranges;
  }

  async function openReader(expectedRegion) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const requests = [], responses = [], errors = [];
    page.on("request", request => {
      if (request.url() === blob) requests.push(request.headers().range);
    });
    page.on("response", response => {
      if (response.url() !== blob) return;
      const headers = response.headers();
      responses.push({range: response.request().headers().range, status: response.status(),
        region: headers[regionHeader], revision: headers[buildRevisionHeader]});
    });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(edge);
    assert.equal(new URL(page.url()).origin, edge, "The browser drill was redirected away from the configured edge");
    await page.getByLabel("Library ID").fill(library);
    await page.getByLabel("Access token").fill(credential);
    await page.getByRole("button", {name: "Open library", exact: true}).click();
    await page.getByLabel("Search titles", {exact: true}).fill(title);
    await page.getByRole("button", {name: title, exact: true}).click();
    await page.getByRole("button", {name: "Read " + filename, exact: true}).click();
    const readerText = page.locator("#readerText");
    await readerText.getByText("First page", {exact: true}).waitFor();
    checkRanges(responses, expectedRegion);
    assert.ok(!requests.includes(secondPageRange), "The reader fetched page two before it was opened");
    return {page, readerText, requests, responses, errors};
  }

  async function readNextPage({page, readerText, requests, responses, errors}, expectedRegion, deadline) {
    const started = performance.now(), beforeRequests = requests.length, beforeResponses = responses.length;
    const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
    await page.getByRole("button", {name: "Next page", exact: true}).click({timeout: remaining()});
    await Promise.all([
      readerText.getByText("Second page", {exact: true}).waitFor({timeout: remaining()}),
      page.locator("#annotationList").getByText(comment, {exact: true}).waitFor({timeout: remaining()})
    ]);
    assert.equal(await page.getByLabel("Page", {exact: true}).inputValue({timeout: remaining()}), "2");
    assert.deepEqual(errors, []);
    const ranges = checkRanges(responses.slice(beforeResponses), expectedRegion);
    assert.ok(ranges.some(({range}) => range === secondPageRange), "The reader did not load the uncached second page");
    assert.ok(performance.now() <= deadline, "The browser PDF reader exceeded the configured deadline");
    return {recoveryMs: Math.round(performance.now() - started),
      attempts: requests.slice(beforeRequests).filter(range => range === secondPageRange).length,
      region: expectedRegion, pageWithAnnotation: 2};
  }

  try {
    const reader = await openReader(region);
    return {
      recover: (region, deadline) => readNextPage(reader, region, deadline),
      async failback(region, deadline) {
        const returned = await openReader(region);
        return readNextPage(returned, region, deadline);
      },
      close: () => browser.close()
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
