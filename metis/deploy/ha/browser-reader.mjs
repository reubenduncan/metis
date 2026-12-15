import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {rangedPdf, secondPageRange} from "../../fixtures/ranged-pdf.mjs";
import {buildRevisionHeader} from "../../service/build-revision.mjs";
import {regionHeader} from "../regions/read-continuity.mjs";

export async function browserReaderProbe({edge, library, token, buildRevision}) {
  const base = edge + "/v1/libraries/" + library;
  const itemPath = "/items/" + randomUUID();
  const title = "Browser failover reference";
  const filename = "Failover.pdf";
  const comment = "Annotation on the second page before failover";
  const pdf = rangedPdf();
  const attachment = createHash("sha256").update(pdf).digest("hex");
  const blob = base + "/blobs/" + attachment;

  async function seed(path, data, status, headers = {"content-type": "application/json"}) {
    const response = await fetch(base + path, {
      method: "PUT", body: Buffer.isBuffer(data) ? data : JSON.stringify(data), signal: AbortSignal.timeout(10000),
      headers: {authorization: "Bearer " + token, "idempotency-key": randomUUID(), ...headers}
    });
    assert.equal(response.status, status, "Could not seed the browser failover fixture at " + path);
    assert.equal(response.headers.get(regionHeader), "west");
    await response.body?.cancel();
  }
  await seed(itemPath, {baseRevision: 0, data: {type: "report", title}}, 200);
  await seed(itemPath + "/pdf/" + attachment, pdf, 201, {"content-type": "application/pdf", "x-metis-filename": filename});
  await seed(itemPath + "/annotations/" + randomUUID(), {attachment, kind: "page-note", page: 2, baseRevision: 0, comment}, 200);

  const browser = await chromium.launch();
  try {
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
    await page.getByLabel("Library ID").fill(library);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library", exact: true}).click();
    await page.getByRole("button", {name: title, exact: true}).click();
    await page.getByRole("button", {name: "Read " + filename, exact: true}).click();
    const readerText = page.locator("#readerText");
    const pageNumber = page.getByLabel("Page", {exact: true});
    await readerText.getByText("First page", {exact: true}).waitFor();
    assert.ok(responses.some(({status, region}) => status === 206 && region === "west"), "Page one bypassed the primary gateway");
    assert.ok(!requests.includes(secondPageRange), "The reader fetched page two before the outage");

    return {
      async recover() {
        const started = performance.now();
        await page.getByRole("button", {name: "Next page", exact: true}).click();
        await page.getByText("Waiting for the PDF connection…", {exact: true}).waitFor({timeout: 20000});
        assert.equal(await pageNumber.inputValue(), "2");
        await readerText.getByText("Second page", {exact: true}).waitFor({timeout: 65000});
        await page.locator("#annotationList").getByText(comment, {exact: true}).waitFor();
        assert.equal(await pageNumber.inputValue(), "2");
        assert.deepEqual(errors, []);

        const attempts = requests.filter(range => range === secondPageRange).length;
        assert.ok(attempts >= 2, "Chromium did not retry the interrupted page range");
        const recovered = responses.find(({range, status}) => range === secondPageRange && status === 206);
        assert.equal(recovered?.region, "east", "Page two did not load through the surviving gateway");
        if (buildRevision) {
          assert.ok(responses.filter(({status}) => status === 206).every(({revision}) => revision === buildRevision),
            "A gateway served the browser PDF from a different build");
        }
        return {recoveryMs: Math.round(performance.now() - started), attempts, region: recovered.region, pageWithAnnotation: 2};
      },
      close: () => browser.close()
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
