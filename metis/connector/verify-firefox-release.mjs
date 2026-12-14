import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const [candidate, previous, ...extra] = process.argv.slice(2);
if (!candidate || extra.length) {
  throw new Error("Pass the signed Firefox candidate XPI and optionally the previous signed XPI.");
}
const result = spawnSync(process.execPath, ["--test", fileURLToPath(new URL("firefox.browser.test.mjs", import.meta.url))], {
  stdio: "inherit",
  env: {...process.env, METIS_FIREFOX_SIGNED_XPI: resolve(candidate), METIS_FIREFOX_PREVIOUS_XPI: previous ? resolve(previous) : ""}
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
