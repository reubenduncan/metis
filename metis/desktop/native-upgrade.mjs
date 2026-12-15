import {execFile, spawnSync} from "node:child_process";
import {mkdir, mkdtemp, rm, stat} from "node:fs/promises";
import {extname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {installedDesktopPayload, verifyDesktopPayload} from "./package-payload.mjs";

const exec = promisify(execFile);
const setupArgs = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
export const persistenceTest = "a fresh desktop profile reads, annotates and extracts PDF text locally";

async function run(file, args, timeout = 90000) {
  try { await exec(file, args, {timeout, windowsHide: true}); }
  catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw error;
  }
}

async function releaseImages(previous, candidate) {
  const extension = process.platform === "darwin" && process.arch === "arm64" ? ".dmg"
    : process.platform === "win32" && process.arch === "x64" ? ".exe" : null;
  if (!extension) throw new Error("Verify a native upgrade on Apple Silicon macOS or Windows x64");
  if (!previous || !candidate) throw new Error("Provide the previous signed installer and the candidate signed installer");
  const paths = [resolve(previous), resolve(candidate)];
  if (paths[0] === paths[1]) throw new Error("Provide installers for two distinct releases");
  for (const path of paths) {
    if (extname(path).toLowerCase() !== extension || !(await stat(path)).isFile()) {
      throw new Error("Expected a Metis installer ending in " + extension + " at " + path);
    }
  }
  return paths;
}

export async function nativeUpgrade(previous, candidate, root) {
  const images = await releaseImages(previous, candidate);
  const install = join(root, "Metis Installed");
  await mkdir(install);
  async function installCandidate(installImage) {
    const executable = await installImage(images[1]);
    await verifyDesktopPayload(installedDesktopPayload(executable));
    return executable;
  }
  if (process.platform === "darwin") {
    for (const image of images) {
      await run("hdiutil", ["verify", image]);
      await run("xcrun", ["stapler", "validate", image]);
      await run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", image]);
    }
    async function installImage(image) {
      const volume = await mkdtemp(join(root, "disk-image-"));
      await run("hdiutil", ["attach", image, "-nobrowse", "-readonly", "-mountpoint", volume]);
      const app = join(install, "Metis.app");
      try {
        const source = join(volume, "Metis.app");
        await run("codesign", ["--verify", "--deep", "--strict", source]);
        // Finder replaces the bundle in place, including resources removed by the update.
        await rm(app, {recursive: true, force: true});
        await run("ditto", [source, app]);
        await run("codesign", ["--verify", "--deep", "--strict", app]);
        return join(app, "Contents", "MacOS", "Metis");
      } finally {
        await run("hdiutil", ["detach", volume]);
      }
    }
    return {installPrevious: () => installImage(images[0]), installCandidate: () => installCandidate(installImage)};
  }

  const verify = file => run(process.env.METIS_WIN_SIGNTOOL ?? "signtool.exe", ["verify", "/pa", "/tw", file]);
  for (const image of images) await verify(image);
  async function runSetup(image) {
    await run(image, [...setupArgs, "/SP-", "/NOICONS", "/RESTARTEXITCODE=3010", "/DIR=" + install]);
    const executable = join(install, "Metis.exe");
    await verify(executable);
    return executable;
  }
  return {installPrevious: () => runSetup(images[0]), installCandidate: () => installCandidate(runSetup),
    async uninstall() {
      const uninstaller = join(install, "unins000.exe");
      try { await stat(uninstaller); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      await verify(uninstaller);
      await run(uninstaller, setupArgs);
    }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [previous, candidate] = await releaseImages(...process.argv.slice(2));
    const result = spawnSync(process.execPath, ["--test", "--test-name-pattern", persistenceTest,
      fileURLToPath(new URL("./window.test.mjs", import.meta.url))], {stdio: "inherit",
      env: {...process.env, METIS_TEST_PREVIOUS_INSTALLER: previous, METIS_TEST_INSTALLER: candidate}});
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
