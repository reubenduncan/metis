import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {loadProfile} from "./profile.mjs";
import {systemCredentials} from "./system-credentials.mjs";

function testVault(tag = "v11") {
  const entries = new Map();
  let rotate = false;
  return {
    system: {
      async encryptStringAsync(value) {
        const bytes = Buffer.concat([Buffer.from(tag), randomBytes(24)]);
        entries.set(bytes.toString("base64"), value);
        return bytes;
      },
      async decryptStringAsync(bytes) {
        const result = entries.get(bytes.toString("base64"));
        if (!result) throw new Error("Key unavailable");
        return {result, shouldReEncrypt: rotate};
      }
    },
    rotate() { rotate = true; }
  };
}

test("migrate existing desktop credentials and keep them sealed during port updates and key rotation", async t => {
  const home = await mkdtemp(join(tmpdir(), "metis-profile-test-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const path = join(home, "settings.json");
  const stored = async () => JSON.parse(await readFile(path, "utf8"));
  const oldProfile = await loadProfile(home);
  await oldProfile.savePort(8755);
  const legacy = await stored();
  const fallback = systemCredentials(testVault("v10").system, "linux");
  await loadProfile(home, fallback);
  assert.deepEqual(await stored(), legacy);

  const vault = testVault(), store = systemCredentials(vault.system, "linux");
  const migrated = await loadProfile(home, store);
  assert.equal(migrated.library, legacy.library);
  assert.equal(migrated.port, legacy.port);
  for (const key of ["token", "password", "admin"]) assert.equal(migrated[key], legacy[key]);
  const sealed = await stored();
  assert.deepEqual(Object.keys(sealed).sort(), ["library", "port", "protectedCredentials"]);
  assert.equal(sealed.protectedCredentials.version, 1);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);

  await migrated.savePort(8756);
  assert.deepEqual(await stored(), {...sealed, port: 8756});
  assert.equal((await loadProfile(home, store)).password, legacy.password);
  assert.deepEqual(await stored(), {...sealed, port: 8756});
  vault.rotate();
  assert.equal((await loadProfile(home, store)).admin, legacy.admin);
  const rotated = await stored();
  assert.notEqual(rotated.protectedCredentials.ciphertext, sealed.protectedCredentials.ciphertext);
  assert.deepEqual(rotated, {library: legacy.library, port: 8756, protectedCredentials: rotated.protectedCredentials});
  const nextLibrary = randomUUID();
  await (await loadProfile(home, store)).adoptLibrary(nextLibrary);
  const adopted = await loadProfile(home, store);
  assert.equal(adopted.library, nextLibrary);
  assert.equal(adopted.token, legacy.token);
  assert.deepEqual(Object.keys(await stored()).sort(), ["library", "port", "protectedCredentials"]);
});

test("an unavailable system store or corrupt profile leaves existing credential bytes untouched", async t => {
  const home = await mkdtemp(join(tmpdir(), "metis-profile-locked-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const path = join(home, "settings.json");
  const locked = systemCredentials({async encryptStringAsync() { throw new Error("Locked keychain"); }}, "darwin");
  await assert.rejects(loadProfile(home, locked), /Unlock the system credential store/);
  await assert.rejects(readFile(path), {code: "ENOENT"});
  await loadProfile(home);
  const plaintext = await readFile(path, "utf8");
  await assert.rejects(loadProfile(home, locked), /Unlock the system credential store/);
  assert.equal(await readFile(path, "utf8"), plaintext);

  const store = systemCredentials(testVault().system, "linux");
  await loadProfile(home, store);
  const protectedFile = await readFile(path, "utf8");
  await assert.rejects(loadProfile(home), /unlock its system credential store/);
  await assert.rejects(loadProfile(home, systemCredentials(testVault().system, "linux")), /Unlock the system credential store/);
  assert.equal(await readFile(path, "utf8"), protectedFile);

  const wrongLibrary = JSON.stringify({...JSON.parse(protectedFile), library: randomUUID()});
  await writeFile(path, wrongLibrary);
  await assert.rejects(loadProfile(home, store), /different Metis library/);
  assert.equal(await readFile(path, "utf8"), wrongLibrary);
});
