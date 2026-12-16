import {access, cp, lstat, mkdir, readFile, readdir} from "node:fs/promises";
import {basename, dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {isDeepStrictEqual} from "node:util";
import {build} from "esbuild";

const source = fileURLToPath(new URL("../", import.meta.url));
const root = join(source, "..");
const entries = ["package.json", "openapi.yaml", "events.schema.json", "agents", "client", "citations", "service", "desktop"];
const buildFiles = new Set(["build", "package.mjs", "package-payload.mjs", "fetch-mysql.mjs", "installer.mjs",
  "native-upgrade.mjs", "windows.iss", "freeze-zotero.py", "linux-package.mjs"]);
const renderer = "client/build/library.mjs";
const citations = [
  {directory: "styles", required: "apa.csl", matches: name => name.endsWith(".csl")},
  {directory: "chrome/content/zotero/locale/csl", required: "locales-en-US.xml", matches: name => /^locales-[\w-]+\.xml$/.test(name)}
];

function packagedSource(path) {
  return !path.endsWith(".test.mjs") && !buildFiles.has(basename(path));
}

export function desktopManifest(version) {
  return {name: "metis", productName: "Metis", version, main: "metis/desktop/main.mjs"};
}

export async function copyDesktopPayload(app) {
  await requireCitationSources();
  const modules = join(app, "metis");
  await mkdir(modules, {recursive: true});
  // npm needs the lockfile in staging. Electron Packager omits it from the installed app.
  for (const path of [...entries, "package-lock.json"]) {
    await cp(join(source, path), join(modules, path), {recursive: true, filter: packagedSource});
  }
  // Keep the runtime paths that citeproc uses, omitting the submodules' Git links.
  for (const path of [...citations.map(({directory}) => directory), "COPYING"]) {
    await mkdir(dirname(join(app, path)), {recursive: true});
    await cp(join(root, path), join(app, path), {recursive: true, filter: file => basename(file) !== ".git"});
  }
}

async function requireCitationSources() {
  for (const {directory, required} of citations) {
    try { await access(join(root, directory, required)); }
    catch (error) {
      if (error.code === "ENOENT") throw new Error("Initialize the citation submodules before building or verifying the desktop", {cause: error});
      throw error;
    }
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
  async function verifyFile(sourcePath, target, text) {
    const expected = await readFile(sourcePath);
    const actual = await requirePackageFile(app, target);
    // Native builders and the verification checkout may use different line endings.
    compare(target, text ? sourceText(expected) === sourceText(actual) : expected.equals(actual));
  }

  async function verifyDirectory(path, names) {
    const expected = new Set(names);
    for (const name of await readdir(join(app, path))) {
      if (!expected.has(name)) throw new Error("Unexpected desktop package entry " + join(path, name));
    }
  }

  async function verifySource(path) {
    const sourcePath = join(source, path);
    if ((await lstat(sourcePath)).isDirectory()) {
      const names = (await readdir(sourcePath)).filter(packagedSource);
      await verifyDirectory(join("metis", path), path === "client" ? [...names, "build"] : names);
      for (const name of names) await verifySource(join(path, name));
      return;
    }
    const isText = /\.(?:mjs|cjs|html|css|json|yaml|sh)$/.test(path) || basename(path) === ".gitignore";
    await verifyFile(sourcePath, join("metis", path), isText);
  }

  await requireCitationSources();
  const {version} = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const manifest = await requirePackageFile(app, "package.json");
  compare("package.json", isDeepStrictEqual(JSON.parse(manifest), desktopManifest(version)));
  for (const path of entries) await verifySource(path);
  await verifyFile(join(root, "COPYING"), "COPYING", true);
  for (const {directory, matches} of citations) {
    const expected = new Set((await readdir(join(root, directory))).filter(matches));
    for (const name of expected) {
      const path = join(directory, name);
      await verifyFile(join(root, path), path, true);
    }
    for (const name of (await readdir(join(app, directory))).filter(matches)) {
      if (!expected.has(name)) throw new Error("Unexpected desktop citation file " + join(directory, name));
    }
  }
  const {outputFiles: [rebuilt]} = await bundleDesktopRenderer(app, {write: false});
  const target = join("metis", renderer);
  compare(target, (await requirePackageFile(app, target)).equals(rebuilt.contents));
  await verifyDirectory(dirname(target), [basename(target)]);
}

export function installedDesktopPayload(executable, platform = process.platform) {
  return join(dirname(executable), platform === "darwin" ? "../Resources/app" : "resources/app");
}
