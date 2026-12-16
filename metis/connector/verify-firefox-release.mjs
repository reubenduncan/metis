import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const [candidateFile, previousFile, ...extra] = process.argv.slice(2);
if (!candidateFile || extra.length) {
  console.error("Pass the signed Firefox candidate XPI and optionally the previous signed XPI.");
  process.exit(1);
}
const candidate = resolve(candidateFile), previous = previousFile ? resolve(previousFile) : "";
if (candidate === previous) {
  console.error("Provide distinct candidate and previous Firefox XPIs.");
  process.exit(1);
}
if (!process.env.DATABASE_URL?.trim()) {
  console.error("Set DATABASE_URL to a disposable Metis database for the signed Firefox upgrade test.");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", fileURLToPath(new URL("firefox.browser.test.mjs", import.meta.url))], {
  stdio: "inherit",
  env: {...process.env, METIS_FIREFOX_SIGNED_XPI: candidate, METIS_FIREFOX_PREVIOUS_XPI: previous}
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
