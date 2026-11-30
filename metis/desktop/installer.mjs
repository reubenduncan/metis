import {execFileSync} from "node:child_process";
import {access, mkdir, mkdtemp, readFile, rm, symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const run = (file, args) => execFileSync(file, args, {stdio: "inherit", windowsHide: true});
const {version} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const bundle = resolve(process.argv[2] ?? "build/desktop");
const output = resolve(process.argv[3] ?? "build/installers");
const platform = process.platform;
if (platform !== "darwin" && !(platform === "win32" && process.arch === "x64")) {
  throw new Error("Build the DMG on macOS or the x64 setup program on Windows x64");
}
await mkdir(output, {recursive: true});

if (platform === "darwin") {
  const app = join(bundle, `Metis-darwin-${process.arch}`, "Metis.app");
  await access(join(app, "Contents", "MacOS", "Metis"));
  const identity = process.env.METIS_MAC_SIGN_IDENTITY;
  const notary = process.env.METIS_MAC_NOTARY_PROFILE;
  if (notary && !identity) throw new Error("Configure a Developer ID signing identity for notarization");
  const image = join(output, `Metis-${version}-${process.arch}.dmg`);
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
    console.log(image);
  } finally { await rm(stage, {recursive: true, force: true}); }
} else {
  const app = join(bundle, "Metis-win32-x64");
  const executable = join(app, "Metis.exe");
  await access(executable);
  const compiler = process.env.METIS_ISCC ?? join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Inno Setup 6", "ISCC.exe");
  const args = [`/DMetisVersion=${version}`, `/DMetisAppDir=${app}`, `/O${output}`];
  const thumbprint = process.env.METIS_WIN_CERT_THUMBPRINT;
  const signtool = process.env.METIS_WIN_SIGNTOOL ?? "signtool.exe";
  if (thumbprint) {
    if (!/^[a-f0-9]{40}$/i.test(thumbprint)) throw new Error("Set a Windows certificate thumbprint as 40 hexadecimal characters");
    if (/[$\p{Cc}"]/u.test(signtool)) throw new Error("Set a SignTool path without quotes or command substitutions");
    const signature = ["sign", "/sha1", thumbprint, "/fd", "SHA256", "/tr", "http://timestamp.digicert.com", "/td", "SHA256"];
    run(signtool, [...signature, executable]);
    args.push("/DMetisSign=1", `/Smetis=$q${signtool}$q ${signature.join(" ")} $f`);
  }
  run(compiler, [...args, fileURLToPath(new URL("./windows.iss", import.meta.url))]);
  const image = join(output, `Metis-${version}-x64-setup.exe`);
  await access(image);
  if (thumbprint) {
    for (const signedFile of [executable, image]) run(signtool, ["verify", "/pa", signedFile]);
  }
  console.log(image);
}
