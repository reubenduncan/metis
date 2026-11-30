import {randomBytes, randomUUID} from "node:crypto";
import {open, readFile, rename, rm} from "node:fs/promises";
import {join} from "node:path";
import {uuid} from "../service/errors.mjs";

async function replaceSettings(path, document) {
  const temporary = path + "." + randomUUID();
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(document));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, {force: true}); }
}

function credentialsFrom(document) {
  const {token, password, admin} = document;
  if (![token, password, admin].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error("Invalid credentials in the Metis profile");
  }
  return {token, password, admin};
}

export async function loadProfile(home, credentialStore) {
  const path = join(home, "settings.json");
  let saved;
  try { saved = await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const fresh = saved === undefined;
  let document;
  if (fresh) {
    const secret = () => randomBytes(32).toString("hex");
    document = {library: randomUUID(), token: secret(), password: secret(), admin: secret()};
  } else {
    try { document = JSON.parse(saved); }
    catch { throw new Error("Invalid Metis profile settings"); }
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("Invalid Metis profile settings");
  const {library, port, protectedCredentials} = document;
  uuid(library);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid port in the Metis profile");

  let credentials, needsNewKey = false;
  if (protectedCredentials === undefined) {
    credentials = credentialsFrom(document);
  } else {
    const {version, ciphertext} = protectedCredentials ?? {};
    if (version !== 1 || typeof ciphertext !== "string" || !ciphertext.length || ciphertext.length > 8192) {
      throw new Error("Invalid protected credentials in the Metis profile");
    }
    if (!credentialStore) throw new Error("Open this profile with Metis and unlock its system credential store");
    const bytes = Buffer.from(ciphertext, "base64");
    if (bytes.toString("base64") !== ciphertext) throw new Error("Invalid protected credentials in the Metis profile");
    const opened = await credentialStore.open(bytes);
    const decoded = JSON.parse(opened.result);
    if (decoded?.library !== library) throw new Error("Protected credentials belong to a different Metis library");
    credentials = credentialsFrom(decoded);
    needsNewKey = opened.shouldReEncrypt === true;
  }

  // Commit the replacement only once the system store has produced a protected value.
  const value = JSON.stringify({library, ...credentials});
  const sealed = credentialStore && (!protectedCredentials || needsNewKey) ? await credentialStore.seal(value) : null;
  if (sealed) {
    const verified = await credentialStore.open(sealed);
    if (verified.result !== value) throw new Error("Could not verify protected Metis credentials");
    document = {library, ...(port !== undefined && {port}),
      protectedCredentials: {version: 1, ciphertext: sealed.toString("base64")}};
  }
  if (fresh || sealed) await replaceSettings(path, document);

  return {library, port, ...credentials, async savePort(nextPort) {
    if (document.port === nextPort) return;
    const next = {...document, port: nextPort};
    await replaceSettings(path, next);
    document = next;
  }};
}
