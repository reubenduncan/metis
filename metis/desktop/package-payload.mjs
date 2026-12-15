import {cp, lstat, mkdir, readFile, readdir} from "node:fs/promises";
import {basename, dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {isDeepStrictEqual} from "node:util";
import {build} from "esbuild";

const source = fileURLToPath(new URL("../", import.meta.url));
const entries = ["package.json", "openapi.yaml", "events.schema.json", "agents", "client", "citations", "service", "desktop"];
const buildFiles = new Set(["build", "package.mjs", "package-payload.mjs", "fetch-mysql.mjs", "installer.mjs",
  "native-upgrade.mjs", "windows.iss", "freeze-zotero.py"]);
const renderer = "client/build/library.mjs";

function packagedSource(path) {
  return !path.endsWith(".test.mjs") && !buildFiles.has(basename(path));
}

export function desktopManifest(version) {
  return {name: "metis", productName: "Metis", version, main: "metis/desktop/main.mjs"};
}

export async function copyDesktopPayload(app) {
  const modules = join(app, "metis");
  await mkdir(modules, {recursive: true});
  // npm needs the lockfile in staging. Electron Packager omits it from the installed app.
  for (const path of [...entries, "package-lock.json"]) {
    await cp(join(source, path), join(modules, path), {recursive: true, filter: packagedSource});
  }
}

export function bundleDesktopRenderer(app, {write = true} = {}) {
  return build({absWorkingDir: source, entryPoints: ["client/library.mjs"], bundle: true, format: "esm",
    outfile: join(app, "metis", renderer), write});
}

async function requirePackageFile(app, path) {
  try { return await readFile(join(app, path)); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new Error("Missing desktop package file " + path, {cause: error});
    throw error;
  }
}

function compare(path, matches) {
  if (!matches) throw new Error("Desktop package content differs from the checkout in " + path);
}

function sourceText(bytes) {
  return bytes.toString("utf8").replaceAll("\r\n", "\n");
}

export async function verifyDesktopPayload(app) {
  async function verifySource(path) {
    if (!packagedSource(path)) return;
    const sourcePath = join(source, path);
    if ((await lstat(sourcePath)).isDirectory()) {
      for (const name of await readdir(sourcePath)) await verifySource(join(path, name));
      return;
    }
    const expected = await readFile(sourcePath);
    const target = join("metis", path);
    const actual = await requirePackageFile(app, target);
    // Native builders and the verification checkout may use different line endings.
    const isText = /\.(?:mjs|cjs|html|css|json|yaml|sh)$/.test(path) || basename(path) === ".gitignore";
    compare(target, isText ? sourceText(expected) === sourceText(actual) : expected.equals(actual));
  }

  const {version} = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const manifest = await requirePackageFile(app, "package.json");
  compare("package.json", isDeepStrictEqual(JSON.parse(manifest), desktopManifest(version)));
  for (const path of entries) await verifySource(path);
  const {outputFiles: [rebuilt]} = await bundleDesktopRenderer(app, {write: false});
  const target = join("metis", renderer);
  compare(target, (await requirePackageFile(app, target)).equals(rebuilt.contents));
}

export function installedDesktopPayload(executable) {
  return join(dirname(executable), process.platform === "darwin" ? "../Resources/app" : "resources/app");
}
