import assert from "node:assert/strict";
import {createWriteStream} from "node:fs";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pipeline} from "node:stream/promises";
import test from "node:test";
import yazl from "yazl";
import {firefoxConnector} from "./build-firefox.mjs";
import {packageFirefoxConnector, verifyFirefoxPackage} from "./package-firefox.mjs";

test("the Firefox submission archive is reproducible and the release check compares its payload to the checkout", async t => {
  const root = await mkdtemp(join(tmpdir(), "metis-firefox-package-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const [first, second, connector, development] = await Promise.all([packageFirefoxConnector(join(root, "one")),
    packageFirefoxConnector(join(root, "two")), firefoxConnector({release: true}), firefoxConnector()]);
  assert.deepEqual(await readFile(first), await readFile(second));
  await verifyFirefoxPackage(first, connector);
  assert.equal(connector.manifest.browser_specific_settings.gecko.id, "@metis-connector");
  assert.equal(connector.manifest.browser_specific_settings.gecko.strict_min_version, "140.0");
  assert.deepEqual(connector.manifest.browser_specific_settings.gecko.data_collection_permissions.required,
    ["authenticationInfo", "browsingActivity", "websiteContent"]);
  assert.equal(connector.manifest.incognito, "not_allowed");
  assert.equal(development.manifest.browser_specific_settings.gecko.strict_min_version, "128.0");

  async function variant(name, files) {
    const path = join(root, name + ".xpi");
    const zip = new yazl.ZipFile();
    for (const [entry, contents] of files) zip.addBuffer(contents, entry);
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(path));
    return path;
  }

  const files = new Map(connector.files);
  // Payload comparison ignores Mozilla's signing records. Firefox checks their signatures at installation.
  files.set("META-INF/mozilla.rsa", Buffer.from("signature fixture"));
  await verifyFirefoxPackage(await variant("signed-layout", files), connector);
  const script = files.get("settings.mjs");
  const changed = Buffer.from(script);
  changed[0] ^= 1;
  files.set("settings.mjs", changed);
  await assert.rejects(verifyFirefoxPackage(await variant("changed", files), connector), /content differs.+settings\.mjs/);
  files.delete("settings.mjs");
  await assert.rejects(verifyFirefoxPackage(await variant("missing", files), connector), /Missing.+settings\.mjs/);
  files.set("settings.mjs", script);
  files.set("extra.mjs", Buffer.from("extra file"));
  await assert.rejects(verifyFirefoxPackage(await variant("extra", files), connector), /Unexpected.+extra\.mjs/);
});
