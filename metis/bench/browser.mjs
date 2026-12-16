import {chromium} from "playwright";

const warmup = 5;
const sampleCount = 30;

async function samples(measure) {
  const times = [];
  for (let i = 0; i < warmup + sampleCount; i++) {
    const elapsed = await measure(i);
    if (i >= warmup) times.push(elapsed);
  }
  return times;
}

export async function sampleBrowser({origin, scope, token, title, noteLength, titleQueries, specialistQueries}) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    await page.goto(origin);
    await page.getByLabel("Library ID").fill(scope);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", {name: "Open library"}).click();
    const searchBox = page.locator("#search");
    const mode = page.getByLabel("Search in");
    const grid = page.getByRole("grid", {name: "Search results"});
    await grid.getByRole("button").first().waitFor();
    function sampleSearch(queries) {
      return samples(async i => {
        const [query, prefix] = queries[i % queries.length];
        await page.evaluate(expected => {
          let start;
          const input = document.getElementById("search"), viewport = document.getElementById("itemsViewport");
          input.addEventListener("input", () => { start = performance.now(); }, {once: true, capture: true});
          globalThis.metisBenchmark = new Promise((resolve, reject) => {
            const observer = new MutationObserver(() => {
              if (start === undefined || !viewport.querySelector(".result-title")?.textContent.startsWith(expected)) return;
              observer.disconnect();
              clearTimeout(timeout);
              // The second animation callback follows the first opportunity to paint the new rows.
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
            });
            observer.observe(viewport, {childList: true, subtree: true, characterData: true});
            const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Results did not render")); }, 5000);
          });
        }, prefix);
        await searchBox.fill(query);
        return page.evaluate(() => globalThis.metisBenchmark);
      });
    }
    const search = await sampleSearch(titleQueries);
    await mode.selectOption("metadata");
    const specialistSearch = await sampleSearch(specialistQueries);
    await mode.selectOption("titles");

    await searchBox.fill(title);
    await grid.getByRole("button", {name: title, exact: true}).click();
    await page.waitForFunction(length => document.getElementById("note").value.length >= length, noteLength);
    await page.context().setOffline(true);
    async function sampleEditor(control) {
      await control.focus();
      await control.evaluate(node => node.setSelectionRange(node.value.length, node.value.length));
      return samples(async () => {
        await control.evaluate(node => {
          globalThis.metisBenchmark = new Promise((resolve, reject) => {
            let start;
            const timeout = setTimeout(() => reject(new Error("Editor did not accept the keystroke")), 5000);
            node.addEventListener("keydown", () => { start = performance.now(); }, {once: true, capture: true});
            node.addEventListener("input", () => {
              clearTimeout(timeout);
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
            }, {once: true});
          });
        });
        await control.press("x");
        return page.evaluate(() => globalThis.metisBenchmark);
      });
    }
    const note = await sampleEditor(page.getByLabel("Shared note", {exact: true}));
    const metadata = await sampleEditor(page.getByLabel("Title", {exact: true}));
    return {search, specialistSearch, note, metadata};
  } finally { await browser.close(); }
}
