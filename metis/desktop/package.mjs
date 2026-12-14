import {execFileSync} from "node:child_process";
import {cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {packager} from "@electron/packager";
import {build} from "esbuild";
import {findMysql} from "./mysql-distribution.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(source, "..");
const runtime = process.env.METIS_MYSQL_HOME;
if (!runtime) throw new Error("Set METIS_MYSQL_HOME to an unpacked, clean MySQL distribution for this platform");
await findMysql(runtime);
const contents = await readdir(runtime);
if (contents.includes("data") || contents.includes("var")) throw new Error("Expected a pristine MySQL distribution without instance data");
const stage = await mkdtemp(join(tmpdir(), "metis-package-"));
const app = join(stage, "app");
const moduleDir = join(app, "metis");
const output = resolve(process.argv[2] ?? join(source, "build", "desktop"));
const metadata = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
const signIdentity = process.env.METIS_MAC_SIGN_IDENTITY;
try {
  await mkdir(moduleDir, {recursive: true});
  for (const path of ["package.json", "package-lock.json", "openapi.yaml", "events.schema.json", "agents", "client", "citations", "service", "desktop"]) {
    await cp(join(source, path), join(moduleDir, path), {recursive: true,
      filter: file => !file.endsWith(".test.mjs") && !["build", "package.mjs", "fetch-mysql.mjs", "installer.mjs", "native-upgrade.mjs",
        "windows.iss", "freeze-zotero.py"].includes(basename(file))});
  }
  // Keep the same relative paths that the source build uses to load CSL data.
  for (const path of ["styles", "chrome/content/zotero/locale/csl", "COPYING"]) {
    await mkdir(dirname(join(app, path)), {recursive: true});
    await cp(join(root, path), join(app, path), {recursive: true, filter: file => basename(file) !== ".git"});
  }
  await build({entryPoints: [join(source, "client/library.mjs")], bundle: true, format: "esm",
    outfile: join(moduleDir, "client/build/library.mjs")});
  // Running via npm supplies the platform's npm CLI file, including on Windows.
  execFileSync(process.execPath, [process.env.npm_execpath, "ci", "--omit=dev", "--ignore-scripts"], {cwd: moduleDir, stdio: "inherit"});
  const mysql = join(stage, "mysql");
  await cp(runtime, mysql, {recursive: true, verbatimSymlinks: true});
  execFileSync("uv", ["run", "--no-project", "--managed-python", "--python", "3.13", "--with", "pyinstaller==6.22.3", "--",
    "python", join(source, "desktop", "freeze-zotero.py"), join(source, "importers", "zotero.py"), stage], {stdio: "inherit"});
  await writeFile(join(app, "package.json"), JSON.stringify({name: "metis", productName: "Metis",
    version: metadata.version, main: "metis/desktop/main.mjs"}));
  const paths = await packager({dir: app, out: output, name: "Metis", appBundleId: "org.metis.reference-manager",
    electronVersion: metadata.devDependencies.electron, extraResource: [mysql, join(stage, "metis-zotero")], asar: false,
    prune: false, platform: process.platform, arch: process.arch, quiet: true,
    ...(process.platform === "darwin" && {protocols: [{name: "Metis Reference", schemes: ["metis"]}],
      osxSign: signIdentity ? {identity: signIdentity, continueOnError: false}
      : {identity: "-", identityValidation: false, preAutoEntitlements: false, continueOnError: false,
        optionsForFile: () => ({hardenedRuntime: false, timestamp: "none"})}})});
  console.log("Desktop bundle:", paths.join(", "));
} finally { await rm(stage, {recursive: true, force: true}); }
