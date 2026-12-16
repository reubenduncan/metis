import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {desktopResearchSettings} from "./research-settings.mjs";

test("the desktop protects model keys and keeps them scoped to the saved endpoint", async t => {
  const home = await mkdtemp(join(tmpdir(), "metis-research-settings-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const file = join(home, "research-provider.json");
  const input = {endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "Metis test model"};
  const secret = "test-key-for-local-provider";
  const sealed = Buffer.from("test-system-credential");
  const credentials = {
    async seal(value) { this.value = value; return sealed; },
    async open(ciphertext) { assert.deepEqual(ciphertext, sealed); return {result: this.value}; }
  };
  let settings = await desktopResearchSettings(home, credentials, {});
  assert.equal(settings.provider(), null);
  await assert.rejects(settings.save({...input, endpoint: "https://public.example/v1/chat/completions"}), /on localhost/);
  await assert.rejects(settings.save({...input, endpoint: input.endpoint + "?secret=value"}), /without credentials/);
  assert.equal((await settings.save({...input, key: secret})).hasKey, true);
  assert.equal(settings.provider().key, secret);
  const stored = await readFile(file, "utf8");
  assert.ok(!stored.includes(secret));
  assert.ok(!JSON.stringify(settings.view()).includes(secret));

  settings = await desktopResearchSettings(home, credentials, {});
  assert.equal(settings.provider().key, secret);
  await assert.rejects(settings.save({...input, reasoningEffort: "automatic"}), /valid reasoning effort/);
  assert.equal((await settings.save({...input, model: "Updated model", reasoningEffort: "low", key: ""})).hasKey, true);
  assert.equal(settings.provider().key, secret);
  assert.equal(settings.provider().model, "Updated model");
  settings = await desktopResearchSettings(home, credentials, {});
  assert.equal(settings.view().reasoningEffort, "low");
  assert.equal(settings.provider().reasoningEffort, "low");
  await settings.save({...input, reasoningEffort: ""});
  assert.equal(settings.provider().reasoningEffort, undefined);
  const locked = await desktopResearchSettings(home, null, {});
  assert.equal(locked.provider(), null);
  assert.match(locked.view().warning, /unlock or replace/);
  await assert.rejects(locked.save(input), /replacement API key/);
  assert.equal((await locked.save({...input, clearKey: true})).hasKey, false);
  assert.equal(locked.provider().key, undefined);
  await settings.save({...input, key: secret});
  assert.equal((await settings.save({...input, endpoint: input.endpoint.replace("11434", "8800")})).hasKey, false);
  assert.equal(settings.provider().key, undefined);
  await settings.save(null);
  assert.equal((await desktopResearchSettings(home, credentials, {})).provider(), null);
  await assert.rejects(readFile(file), {code: "ENOENT"});
});

test("operator-managed provider settings retain precedence and keep environment keys private", async t => {
  const home = await mkdtemp(join(tmpdir(), "metis-managed-research-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const endpoint = "http://127.0.0.1:8080/chat";
  const env = {METIS_AI_URL: endpoint, METIS_AI_MODEL: "Installation model", METIS_AI_KEY: "secret"};
  const settings = await desktopResearchSettings(home, null, env);
  assert.deepEqual(settings.view(), {managed: true, model: "Installation model"});
  assert.equal(settings.provider().key, "secret");
  await assert.rejects(settings.save(null), /managed by the installation/);
  const unprotected = await desktopResearchSettings(home, null, {});
  await assert.rejects(unprotected.save({endpoint, model: "Private", key: "secret"}), /system credential store/);
  assert.equal(unprotected.provider(), null);
  await assert.rejects(readFile(join(home, "research-provider.json")), {code: "ENOENT"});
});
