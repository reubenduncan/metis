import {execFileSync} from "node:child_process";
import {access, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {installedDesktopPayload, verifyDesktopPayload} from "./package-payload.mjs";

const runNative = (file, args) => execFileSync(file, args, {stdio: "inherit", windowsHide: true});
const {version} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

async function stageInstaller(output, filename, build) {
  await mkdir(output, {recursive: true});
  const stage = await mkdtemp(join(output, ".metis-installer-"));
  const staged = join(stage, filename), destination = join(output, filename);
  try {
    await build(staged);
    await rename(staged, destination);
    return destination;
  } finally { await rm(stage, {recursive: true, force: true}); }
}

async function macInstaller({bundle, output, arch, env, signedRelease, run}) {
  const identity = env.METIS_MAC_SIGN_IDENTITY;
  const notary = env.METIS_MAC_NOTARY_PROFILE;
  if (signedRelease && (!identity || !notary)) {
    throw new Error("Set METIS_MAC_SIGN_IDENTITY and METIS_MAC_NOTARY_PROFILE for a signed Mac release");
  }
  if (notary && !identity) throw new Error("Configure a Developer ID signing identity for notarization");
  const app = join(bundle, `Metis-darwin-${arch}`, "Metis.app");
  const executable = join(app, "Contents", "MacOS", "Metis");
  await access(executable);
  if (signedRelease) await verifyDesktopPayload(installedDesktopPayload(executable, "darwin"));
  return stageInstaller(output, `Metis-${version}-${arch}.dmg`, async image => {
    const stage = await mkdtemp(join(tmpdir(), "metis-dmg-"));
    try {
      run("codesign", ["--verify", "--deep", "--strict", app]);
      run("ditto", [app, join(stage, "Metis.app")]);
      await symlink("/Applications", join(stage, "Applications"));
      run("hdiutil", ["create", "-srcfolder", stage, "-volname", "Metis", "-format", "UDZO", image]);
      if (identity) run("codesign", ["--sign", identity, "--timestamp", "--identifier", "org.metis.reference-manager", image]);
      if (notary) {
        run("xcrun", ["notarytool", "submit", image, "--keychain-profile", notary, "--wait"]);
        run("xcrun", ["stapler", "staple", image]);
        run("xcrun", ["stapler", "validate", image]);
      }
      run("hdiutil", ["verify", image]);
      if (signedRelease) run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", image]);
    } finally { await rm(stage, {recursive: true, force: true}); }
  });
}

async function windowsInstaller({bundle, output, env, signedRelease, run}) {
  const thumbprint = env.METIS_WIN_CERT_THUMBPRINT;
  const signtool = env.METIS_WIN_SIGNTOOL ?? "signtool.exe";
  if (signedRelease && !thumbprint) throw new Error("Set METIS_WIN_CERT_THUMBPRINT for a signed Windows release");
  if (thumbprint) {
    if (!/^[a-f0-9]{40}$/i.test(thumbprint)) throw new Error("Set a Windows certificate thumbprint as 40 hexadecimal characters");
    if (/[$\p{Cc}"]/u.test(signtool)) throw new Error("Set a SignTool path without quotes or command substitutions");
  }
  const app = join(bundle, "Metis-win32-x64");
  const executable = join(app, "Metis.exe");
  const payload = installedDesktopPayload(executable, "win32");
  await access(executable);
  if (signedRelease) await verifyDesktopPayload(payload);
  const compiler = env.METIS_ISCC ?? join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Inno Setup 6", "ISCC.exe");
  return stageInstaller(output, `Metis-${version}-x64-setup.exe`, async image => {
    const inventory = join(dirname(image), "metis-app-inventory.txt");
    const paths = (await readdir(payload, {recursive: true, withFileTypes: true}))
      .map(entry => relative(payload, join(entry.parentPath, entry.name)).split(sep).join("\\")).sort();
    await writeFile(inventory, "\uFEFF" + paths.join("\r\n") + "\r\n");
    const args = [`/DMetisVersion=${version}`, `/DMetisAppDir=${app}`, `/DMetisAppInventory=${inventory}`, `/O${dirname(image)}`];
    if (thumbprint) {
      const signature = ["sign", "/sha1", thumbprint, "/fd", "SHA256", "/tr", "http://timestamp.digicert.com", "/td", "SHA256"];
      run(signtool, [...signature, executable]);
      args.push("/DMetisSign=1", `/Smetis=$q${signtool}$q ${signature.join(" ")} $f`);
    }
    run(compiler, [...args, fileURLToPath(new URL("./windows.iss", import.meta.url))]);
    if (thumbprint) {
      for (const signedFile of [executable, image]) run(signtool, ["verify", "/pa", "/tw", signedFile]);
    }
  });
}

export function buildInstaller({bundle = "build/desktop", output, platform = process.platform, arch = process.arch,
  env = process.env, signedRelease = false, run = runNative} = {}) {
  const destination = output ?? (signedRelease ? "build/signed-installers" : "build/installers");
  const config = {bundle: resolve(bundle), output: resolve(destination), arch, env, signedRelease, run};
  if (platform === "darwin") return macInstaller(config);
  if (platform === "win32" && arch === "x64") return windowsInstaller(config);
  throw new Error("Build the DMG on macOS or the x64 setup program on Windows x64");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {positionals: [bundle, output], values} = parseArgs({
    allowPositionals: true, options: {"signed-release": {type: "boolean"}}
  });
  console.log(await buildInstaller({bundle, output, signedRelease: values["signed-release"]}));
}
