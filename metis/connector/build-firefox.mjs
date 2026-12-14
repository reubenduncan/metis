import {copyFile, mkdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const assets = ["background.mjs", "browser-api.mjs", "capture-queue.mjs", "capture-store.mjs", "capture-tab.mjs", "connection.mjs", "extract.mjs",
  "settings.css", "settings.html", "settings.mjs"];

export async function buildFirefoxConnector(output) {
  const manifest = JSON.parse(await readFile(new URL("manifest.json", import.meta.url), "utf8"));
  manifest.background = {scripts: [manifest.background.service_worker], type: manifest.background.type};
  manifest.browser_specific_settings = {gecko: {
    id: "@metis-connector",
    strict_min_version: "128.0",
    data_collection_permissions: {required: ["authenticationInfo", "browsingActivity", "websiteContent"]}
  }};
  await mkdir(output, {recursive: true});
  await Promise.all(assets.map(path => copyFile(new URL(path, import.meta.url), join(output, path))));
  await writeFile(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = process.argv[2] ?? fileURLToPath(new URL("../build/connector-firefox/", import.meta.url));
  await buildFirefoxConnector(output);
  console.log("Firefox connector written to " + output);
}
