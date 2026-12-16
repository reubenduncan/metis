import assert from "node:assert/strict";
import {createWriteStream} from "node:fs";
import {mkdir, mkdtemp, rename, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {pipeline} from "node:stream/promises";
import {fileURLToPath, pathToFileURL} from "node:url";
import yauzl from "yauzl";
import yazl from "yazl";
import {firefoxConnector} from "./build-firefox.mjs";

export async function packageFirefoxConnector(output) {
  const {manifest, files} = await firefoxConnector({release: true});
  const name = "metis-connector-firefox-" + manifest.version + ".zip";
  await mkdir(output, {recursive: true});
  const work = await mkdtemp(join(output, ".firefox-"));
  try {
    const zip = new yazl.ZipFile();
    for (const [path, bytes] of files) {
      zip.addBuffer(bytes, path, {compress: false, mtime: new Date(2000, 0, 1), forceDosTimestamp: true});
    }
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(join(work, name)));
    const path = resolve(output, name);
    await rename(join(work, name), path);
    return path;
  } finally { await rm(work, {recursive: true, force: true}); }
}

export async function verifyFirefoxPackage(path, {manifest, files}) {
  const zip = await yauzl.openPromise(path, {autoClose: false, strictFileNames: true});
  const remaining = new Map(files);
  const seen = new Set();
  try {
    assert.ok(zip.entryCount <= files.size + 6, "Too many Firefox package entries");
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      assert.ok(!seen.has(name), "Duplicate Firefox package entry " + name);
      seen.add(name);
      // Firefox performs the cryptographic checks when it installs the XPI.
      if (/^META-INF\/(?:|manifest\.mf|mozilla\.(?:rsa|sf)|cose\.(?:manifest|sig))$/.test(name)) continue;
      const expected = remaining.get(name);
      assert.ok(expected, "Unexpected Firefox package entry " + name);
      assert.ok(entry.uncompressedSize <= (name === "manifest.json" ? 16_000 : expected.length), "Oversized Firefox package entry " + name);
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      const actual = Buffer.concat(chunks);
      if (name === "manifest.json") assert.deepEqual(JSON.parse(actual), manifest, "Firefox manifest differs from the checkout");
      else assert.ok(expected.equals(actual), "Firefox package content differs from the checkout in " + name);
      remaining.delete(name);
    }
    assert.equal(remaining.size, 0, "Missing Firefox package entries " + [...remaining.keys()].join(", "));
  } finally { zip.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = process.argv[2] ?? fileURLToPath(new URL("../build/connector-firefox-release/", import.meta.url));
  console.log(await packageFirefoxConnector(output));
}
