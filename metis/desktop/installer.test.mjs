import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import {access, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {buildInstaller} from "./installer.mjs";
import {bundleDesktopRenderer, copyDesktopPayload, desktopManifest, installedDesktopPayload} from "./package-payload.mjs";

const {version} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "metis-installer-test-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  return {bundle: join(root, "bundle"), output: join(root, "installers"), arch: "arm64", signedRelease: true};
}

async function stageBundle(executable, platform) {
  await mkdir(dirname(executable), {recursive: true});
  await writeFile(executable, "app");
  const payload = installedDesktopPayload(executable, platform);
  await copyDesktopPayload(payload);
  await bundleDesktopRenderer(payload);
  await writeFile(join(payload, "package.json"), JSON.stringify(desktopManifest(version)));
  return payload;
}

test("signed installer builds check the signing configuration before staging any files", async t => {
  const paths = await fixture(t);
  const run = () => assert.fail("Release builds with incomplete signing settings must stop before invoking a native tool");
  await assert.rejects(buildInstaller({...paths, platform: "darwin", run, env: {METIS_MAC_SIGN_IDENTITY: "Example Developer ID"}}),
    /METIS_MAC_SIGN_IDENTITY and METIS_MAC_NOTARY_PROFILE/);
  await assert.rejects(buildInstaller({...paths, platform: "win32", arch: "x64", run, env: {}}), /METIS_WIN_CERT_THUMBPRINT/);
  await assert.rejects(access(paths.output), {code: "ENOENT"});
});

test("a Windows installer replaces the existing artifact only after verifying its timestamp", async t => {
  const paths = await fixture(t);
  const executable = join(paths.bundle, "Metis-win32-x64", "Metis.exe");
  const payload = await stageBundle(executable, "win32");
  const dependency = join(payload, "metis", "node_modules", "écrivain");
  await mkdir(dependency, {recursive: true});
  await writeFile(join(dependency, "package.json"), "{}");
  await mkdir(paths.output);
  const filename = `Metis-${version}-x64-setup.exe`;
  const finalPath = join(paths.output, filename);
  await writeFile(finalPath, "prior verified installer");
  const env = {METIS_WIN_CERT_THUMBPRINT: "a".repeat(40), METIS_WIN_SIGNTOOL: "signtool.exe", METIS_ISCC: "ISCC.exe"};
  const options = {...paths, platform: "win32", arch: "x64", env};
  let rejectTimestamp = true;
  const checks = [];
  const run = (tool, args) => {
    if (tool === "ISCC.exe") {
      const output = args.find(arg => arg.startsWith("/O")).slice(2);
      assert.notEqual(output, paths.output);
      const inventoryArg = "/DMetisAppInventory=";
      const inventory = args.find(arg => arg.startsWith(inventoryArg)).slice(inventoryArg.length);
      const contents = readFileSync(inventory, "utf8");
      assert.ok(contents.startsWith("\uFEFF"));
      const files = contents.slice(1).trimEnd().split("\r\n");
      assert.ok(files.includes("metis\\client\\build\\library.mjs"));
      assert.ok(files.includes("metis\\node_modules\\écrivain"));
      assert.ok(files.includes("metis\\node_modules\\écrivain\\package.json"));
      writeFileSync(join(output, filename), "new installer");
    } else if (args[0] === "verify") {
      assert.deepEqual(args.slice(0, 3), ["verify", "/pa", "/tw"]);
      checks.push(args.at(-1));
      assert.equal(readFileSync(finalPath, "utf8"), "prior verified installer");
      if (rejectTimestamp && args.at(-1) !== executable) throw new Error("Missing Authenticode timestamp");
    }
  };
  await assert.rejects(buildInstaller({...options, run}), /Missing Authenticode timestamp/);
  assert.equal(await readFile(finalPath, "utf8"), "prior verified installer");
  assert.deepEqual(await readdir(paths.output), [filename]);

  rejectTimestamp = false;
  checks.length = 0;
  assert.equal(await buildInstaller({...options, run}), finalPath);
  assert.equal(await readFile(finalPath, "utf8"), "new installer");
  assert.equal(checks[0], executable);
  assert.equal(checks.length, 2);
  assert.deepEqual(await readdir(paths.output), [filename]);

  await writeFile(join(payload, "metis", "client", "index.html"), "<p>Old application</p>");
  await assert.rejects(buildInstaller({...options, run: () => assert.fail("Stale payloads must never reach signing")}),
    /Desktop package content differs from the checkout in metis[\\/]client[\\/]index\.html/);
  assert.equal(await readFile(finalPath, "utf8"), "new installer");
});

test("a Mac release is exposed only after notarization and Gatekeeper assessment", {
  skip: process.platform === "win32" && "DMG staging creates a Unix Applications symlink"
}, async t => {
  const paths = await fixture(t);
  const executable = join(paths.bundle, "Metis-darwin-arm64", "Metis.app", "Contents", "MacOS", "Metis");
  await stageBundle(executable, "darwin");
  const options = {...paths, platform: "darwin", env: {
    METIS_MAC_SIGN_IDENTITY: "Example Developer ID", METIS_MAC_NOTARY_PROFILE: "example-keychain"
  }};
  const filename = `Metis-${version}-arm64.dmg`, finalPath = join(paths.output, filename);
  let rejectAssessment = true;
  const commands = [];
  const run = (tool, args) => {
    commands.push([tool, ...args]);
    if (tool === "hdiutil" && args[0] === "create") writeFileSync(args.at(-1), "disk image");
    if (tool === "spctl") {
      assert.throws(() => readFileSync(finalPath), {code: "ENOENT"});
      if (rejectAssessment) throw new Error("Gatekeeper rejected the image");
    }
  };
  await assert.rejects(buildInstaller({...options, run}), /Gatekeeper rejected the image/);
  assert.deepEqual(await readdir(paths.output), []);

  rejectAssessment = false;
  commands.length = 0;
  assert.equal(await buildInstaller({...options, run}), finalPath);
  assert.equal(await readFile(finalPath, "utf8"), "disk image");
  assert.deepEqual(commands.slice(-5, -2).map(command => command.slice(0, 3)), [
    ["xcrun", "notarytool", "submit"], ["xcrun", "stapler", "staple"], ["xcrun", "stapler", "validate"]
  ]);
  const [,, stagedImage] = commands.at(-2);
  assert.notEqual(dirname(stagedImage), paths.output);
  assert.deepEqual(commands.at(-2), ["hdiutil", "verify", stagedImage]);
  assert.deepEqual(commands.at(-1), ["spctl", "--assess", "--type", "open", "--context", "context:primary-signature", stagedImage]);
  assert.deepEqual(await readdir(paths.output), [filename]);
});
