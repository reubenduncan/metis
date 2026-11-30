import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {createReadStream, createWriteStream} from "node:fs";
import {cp, lstat, mkdir, mkdtemp, readdir, rename, rm} from "node:fs/promises";
import {basename, dirname, join, resolve} from "node:path";
import {pipeline} from "node:stream/promises";
import {findMysql} from "./mysql-distribution.mjs";

const distributions = new Map([
  ["darwin-arm64", {file: "mysql-8.4.13.1-macos15-arm64.tar.gz",
    sha256: "037e10356421005ad693e62dba823912861f5949facfe7aeca56626d29e01b89"}],
  ["win32-x64", {file: "mysql-8.4.13.1-winx64.zip",
    sha256: "b96b13299bd0e74deaf543ae77d7aea5dac57bfae24ae30902d8899912a43382"}]
]);

async function download(file, destination) {
  for (const base of ["Downloads/MySQL-8.4", "archives/mysql-8.4"]) {
    const response = await fetch(`https://cdn.mysql.com/${base}/${file}`, {signal: AbortSignal.timeout(180000)});
    if (response.ok) {
      await pipeline(response.body, createWriteStream(destination, {flags: "wx"}));
      return;
    }
    await response.body?.cancel();
    if (response.status !== 404) throw new Error("MySQL download failed with HTTP " + response.status);
  }
  throw new Error("Oracle archive unavailable for " + file);
}

const [, , directory, target = `${process.platform}-${process.arch}`, localArchive] = process.argv;
const distribution = distributions.get(target);
if (!directory || !distribution) {
  throw new Error("Usage: node desktop/fetch-mysql.mjs OUTPUT [darwin-arm64|win32-x64] [ARCHIVE]");
}
const output = resolve(directory);
try {
  await lstat(output);
  throw new Error("Choose an unused output path for the MySQL runtime");
} catch (error) { if (error.code !== "ENOENT") throw error; }
await mkdir(dirname(output), {recursive: true});
const temp = await mkdtemp(join(dirname(output), ".metis-mysql-"));
try {
  const archive = localArchive ? resolve(localArchive) : join(temp, distribution.file);
  if (!localArchive) await download(distribution.file, archive);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest("hex") !== distribution.sha256) throw new Error("MySQL archive SHA-256 mismatch");

  const platform = target.split("-")[0];
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe")
    : process.platform === "linux" && platform === "win32" ? "bsdtar" : "tar";
  execFileSync(tar, ["-xf", archive, "-C", temp], {stdio: "inherit"});
  const source = join(temp, distribution.file.replace(/\.(?:tar\.gz|zip)$/, ""));
  const staged = join(temp, "runtime");
  const {binary} = await findMysql(source, platform);
  await mkdir(join(staged, "bin"), {recursive: true});
  await cp(binary, join(staged, "bin", basename(binary)));
  for (const name of await readdir(join(source, "bin"))) {
    if (platform === "win32" && /\.dll$/i.test(name) && !/-debug\.dll$/i.test(name)) {
      await cp(join(source, "bin", name), join(staged, "bin", name));
    }
  }
  for (const name of ["LICENSE", "README", "lib", "share"]) {
    await cp(join(source, name), join(staged, name), {recursive: true, verbatimSymlinks: true,
      filter: file => !/\.(?:a|lib|pdb)$/i.test(file) && !["debug", "pkgconfig"].includes(basename(file))});
  }
  await findMysql(staged, platform);
  await rename(staged, output);
  console.log(output);
} finally { await rm(temp, {recursive: true, force: true}); }
