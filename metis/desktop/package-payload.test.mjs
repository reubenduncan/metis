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

  const style = join(app, "styles", "nature.csl");
  const originalStyle = await readFile(style, "utf8");
  await appendFile(style, "\n<!-- From another style bundle -->\n");
  await assert.rejects(verifyDesktopPayload(app), /differs from the checkout in .*nature\.csl/);
  await writeFile(style, originalStyle);

  const localeDirectory = join(app, "chrome", "content", "zotero", "locale", "csl");
  const french = join(localeDirectory, "locales-fr-FR.xml");
  const originalLocale = await readFile(french, "utf8");
  await unlink(french);
  await assert.rejects(verifyDesktopPayload(app), /Missing desktop package file .*locales-fr-FR\.xml/);
  await writeFile(french, originalLocale.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
  await verifyDesktopPayload(app);

  const extra = join(localeDirectory, "locales-stale.xml");
  await writeFile(extra, originalLocale);
  await assert.rejects(verifyDesktopPayload(app), /Unexpected desktop citation file .*locales-stale\.xml/);
  await unlink(extra);

  const server = join(app, "metis", "service", "server.mjs");
  const original = await readFile(server, "utf8");
  await writeFile(server, original.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
  await verifyDesktopPayload(app);
  await appendFile(server, "\n// Source copied from a different build\n");
  await assert.rejects(verifyDesktopPayload(app), /differs from the checkout in .*server\.mjs/);
  await writeFile(server, original);

  const staleMigration = join(app, "metis", "service", "migrations", "999_old_release.cjs");
  await writeFile(staleMigration, "exports.up = async () => {};\n");
  await assert.rejects(verifyDesktopPayload(app), /Unexpected desktop package entry .*999_old_release\.cjs/);
  await unlink(staleMigration);

  const renderer = join(app, "metis", "client", "build", "library.mjs");
  const staleRenderer = join(app, "metis", "client", "build", "old-library.mjs");
  await writeFile(staleRenderer, "// From another renderer build\n");
  await assert.rejects(verifyDesktopPayload(app), /Unexpected desktop package entry .*old-library\.mjs/);
  await unlink(staleRenderer);
  await appendFile(renderer, "\n// Stale renderer\n");
  await assert.rejects(verifyDesktopPayload(app), /differs from the checkout in .*library\.mjs/);
  await unlink(renderer);
  await assert.rejects(verifyDesktopPayload(app), /Missing desktop package file .*library\.mjs/);
});
