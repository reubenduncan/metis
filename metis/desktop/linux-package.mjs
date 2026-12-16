import {open} from "node:fs/promises";
import {join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {findMysql} from "./mysql-distribution.mjs";

const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const elfMachines = new Map([[62, "x64"], [183, "arm64"]]);

async function linuxExecutableArchitecture(path) {
  const file = await open(path);
  const header = Buffer.alloc(64);
  try {
    const {bytesRead} = await file.read(header, 0, header.length, 0);
    const type = header.readUInt16LE(16);
    if (bytesRead !== header.length || !header.subarray(0, 4).equals(elfMagic) ||
        header[4] !== 2 || header[5] !== 1 || header[6] !== 1 || ![2, 3].includes(type)) {
      throw new Error("Expected a 64-bit little-endian Linux ELF executable at " + path);
    }
    const machine = header.readUInt16LE(18);
    const arch = elfMachines.get(machine);
    if (!arch) throw new Error(`Unsupported Linux executable architecture (${machine}) at ${path}`);
    return arch;
  } finally { await file.close(); }
}

export async function requireLinuxArchitecture(path, expected) {
  const actual = await linuxExecutableArchitecture(path);
  if (actual !== expected) throw new Error(`Expected ${expected} but found ${actual} at ${path}`);
}

export async function debianPackageArchitecture(bundle) {
  const arch = await linuxExecutableArchitecture(join(bundle, "Metis"));
  const {binary} = await findMysql(join(bundle, "resources", "mysql"), "linux");
  const importer = join(bundle, "resources", "metis-zotero", "metis-zotero");
  await Promise.all([
    requireLinuxArchitecture(join(bundle, "chrome-sandbox"), arch),
    requireLinuxArchitecture(join(bundle, "chrome_crashpad_handler"), arch),
    requireLinuxArchitecture(binary, arch),
    // Zotero support was bundled after the first desktop packages.
    requireLinuxArchitecture(importer, arch).catch(error => { if (error.code !== "ENOENT") throw error; })
  ]);
  return arch === "x64" ? "amd64" : "arm64";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Pass the packaged Linux Metis directory");
  console.log(await debianPackageArchitecture(resolve(process.argv[2])));
}
