import assert from "node:assert/strict";
import {appendFile, mkdtemp, readFile, rm, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {bundleDesktopRenderer, copyDesktopPayload, desktopManifest, verifyDesktopPayload} from "./package-payload.mjs";

test("the installed desktop must contain the candidate source and built renderer even when its version matches", async t => {
  const app = await mkdtemp(join(tmpdir(), "metis-desktop-payload-"));
  t.after(() => rm(app, {recursive: true, force: true}));
  const {version} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  await copyDesktopPayload(app);
  await bundleDesktopRenderer(app);
  await unlink(join(app, "metis", "package-lock.json"));
  await writeFile(join(app, "package.json"), JSON.stringify(desktopManifest(version), null, 2) + "\n");
  await verifyDesktopPayload(app);

  const server = join(app, "metis", "service", "server.mjs");
  const original = await readFile(server, "utf8");
  await writeFile(server, original.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
  await verifyDesktopPayload(app);
  await appendFile(server, "\n// Source copied from a different build\n");
  await assert.rejects(verifyDesktopPayload(app), /differs from the checkout in .*server\.mjs/);
  await writeFile(server, original);

  const renderer = join(app, "metis", "client", "build", "library.mjs");
  await appendFile(renderer, "\n// Stale renderer\n");
  await assert.rejects(verifyDesktopPayload(app), /differs from the checkout in .*library\.mjs/);
  await unlink(renderer);
  await assert.rejects(verifyDesktopPayload(app), /Missing desktop package file .*library\.mjs/);
});
