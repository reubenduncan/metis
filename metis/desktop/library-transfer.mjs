import {randomUUID} from "node:crypto";
import {readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {restore} from "../service/backup.mjs";
import {database} from "../service/database.mjs";
import {uuid} from "../service/errors.mjs";
import {replaceProfileFile} from "./profile.mjs";

const pendingPath = home => join(home, "pending-library-restore.json");

export async function pendingLibraryRestore(home) {
  let data;
  try { data = await readFile(pendingPath(home), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const pending = JSON.parse(data);
  for (const field of ["id", "previous", "library"]) uuid(pending[field]);
  return pending;
}

async function committed(connection, pending) {
  const db = database(connection);
  try {
    return Boolean(await db("metis_libraries").where({id: pending.library, restore_id: pending.id}).first("id"));
  } finally { await db.destroy(); }
}

export async function recoverLibraryRestore(connection, home, settings) {
  const pending = await pendingLibraryRestore(home);
  if (!pending) return settings.library;
  if (![pending.previous, pending.library].includes(settings.library)) throw new Error("Pending restore belongs to a different Metis profile");
  const restored = await committed(connection, pending);
  if (restored) await settings.adoptLibrary(pending.library);
  else if (pending.previous !== settings.library) throw new Error("The restored library could not be verified");
  await rm(pendingPath(home), {force: true});
  return restored ? pending.library : settings.library;
}

export async function restoreDesktopLibrary(connection, home, previous, directory, library) {
  const pending = {id: randomUUID(), previous, library};
  await replaceProfileFile(pendingPath(home), pending);
  try {
    await restore(connection, library, join(home, "blobs"), directory, {adoption: pending});
  } catch (error) {
    // An interrupted commit can return an error after the transaction persisted.
    if (await committed(connection, pending)) return;
    await rm(pendingPath(home), {force: true});
    throw error;
  }
}
