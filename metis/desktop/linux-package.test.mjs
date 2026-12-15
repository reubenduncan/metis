import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

const exec = promisify(execFile);
const debian = fileURLToPath(new URL("./debian.sh", import.meta.url));
const linuxOnly = {skip: process.platform !== "linux"};

function elfHeader(machine) {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(machine, 18);
  return header;
}

async function bundleFixture(t, machine) {
  const root = await mkdtemp(join(tmpdir(), "metis-debian-test-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const bundle = join(root, "Metis bundle");
  const mysql = join(bundle, "resources", "mysql");
  const binary = join(mysql, "sbin", "mysqld");
  const importer = join(bundle, "resources", "metis-zotero", "metis-zotero");
  const manifest = join(bundle, "resources", "app", "package.json");
  const messages = join(mysql, "share", "english", "errmsg.sys");
  await Promise.all([binary, importer, manifest, messages].map(path => mkdir(dirname(path), {recursive: true})));
  for (const path of [join(bundle, "Metis"), join(bundle, "chrome-sandbox"), join(bundle, "chrome_crashpad_handler"), binary, importer]) {
    await writeFile(path, elfHeader(machine), {mode: 0o755});
  }
  await writeFile(manifest, JSON.stringify({version: "0.1.0"}));
  await writeFile(messages, "");
  await Promise.all([chmod(bundle, 0o700), chmod(mysql, 0o700), chmod(binary, 0o2700), chmod(messages, 0o600)]);
  return {root, bundle, binary, importer, output: join(root, "Metis installer.deb")};
}

test("Debian packages use the architecture in the bundle, even on a different build host", linuxOnly, async t => {
  for (const [machine, arch] of [[62, "amd64"], [183, "arm64"]]) {
    const {root, bundle, output} = await bundleFixture(t, machine);
    await exec("bash", [debian, bundle, output]);
    const {stdout: architecture} = await exec("dpkg-deb", ["--field", output, "Architecture"]);
    assert.equal(architecture.trim(), arch);
    const {stdout: contents} = await exec("dpkg-deb", ["--contents", output]);
    assert.match(contents, /^drwxr-xr-x\s+root\/root.* \.[/]$/m);
    assert.match(contents, /-rwsr-xr-x\s+root\/root.*\.\/opt\/metis\/chrome-sandbox/);
    assert.match(contents, /^drwxr-xr-x\s+root\/root.*\.\/opt\/metis\/$/m);
    assert.match(contents, /^drwxr-xr-x\s+root\/root.*\.\/opt\/metis\/resources\/mysql\/$/m);
    assert.match(contents, /^-rwxr-xr-x\s+root\/root.*\/mysql\/sbin\/mysqld$/m);
    assert.match(contents, /^-rw-r--r--\s+root\/root.*\/mysql\/share\/english\/errmsg\.sys$/m);
    assert.deepEqual((await readdir(root)).sort(), ["Metis bundle", "Metis installer.deb"]);
    const control = join(root, "control-files");
    await exec("dpkg-deb", ["--control", output, control]);
    const postinst = join(control, "postinst");
    assert.equal((await stat(postinst)).mode & 0o777, 0o755);
    await exec("sh", ["-n", postinst]);
  }
});

test("Debian packaging rejects an incompatible database or malformed bundled importer", linuxOnly, async t => {
  const {bundle, binary, importer, output} = await bundleFixture(t, 62);
  await writeFile(binary, elfHeader(183));
  await assert.rejects(exec("bash", [debian, bundle, output]), /Expected x64 but found arm64.*mysqld/);
  await assert.rejects(access(output), {code: "ENOENT"});

  await writeFile(binary, elfHeader(62));
  await writeFile(importer, "incomplete");
  await assert.rejects(exec("bash", [debian, bundle, output]), /Expected a 64-bit little-endian Linux ELF executable.*metis-zotero/);
  await assert.rejects(access(output), {code: "ENOENT"});
});

test("a failed or concurrent build cannot publish a partial Debian package", linuxOnly, async t => {
  const {root, bundle, output} = await bundleFixture(t, 183);
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "dpkg-deb"), [
    "#!/usr/bin/env bash",
    "printf partial > \"${@: -1}\"",
    "if [[ -z $RACING_INSTALLER ]]; then exit 1; fi",
    "printf 'published by another build' > \"$RACING_INSTALLER\"",
    ""
  ].join("\n"), {mode: 0o755});
  const env = {...process.env, PATH: bin + ":" + process.env.PATH, RACING_INSTALLER: ""};
  await assert.rejects(exec("bash", [debian, bundle, output], {env}), {code: 1});
  await assert.rejects(access(output), {code: "ENOENT"});
  assert.deepEqual((await readdir(root)).sort(), ["Metis bundle", "bin"]);

  await assert.rejects(exec("bash", [debian, bundle, output], {env: {...env, RACING_INSTALLER: output}}),
    /A package already exists/);
  assert.equal(await readFile(output, "utf8"), "published by another build");
  assert.deepEqual((await readdir(root)).sort(), ["Metis bundle", "Metis installer.deb", "bin"]);
});
