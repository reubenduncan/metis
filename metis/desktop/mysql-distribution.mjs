import {access, readdir} from "node:fs/promises";
import {join} from "node:path";

export async function findMysql(base, platform = process.platform) {
  const name = platform === "win32" ? "mysqld.exe" : "mysqld";
  let binary;
  for (const dir of ["bin", "sbin", "libexec"]) {
    const candidate = join(base, dir, name);
    try { await access(candidate); binary = candidate; break; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (!binary) throw new Error("MySQL server executable missing from " + base);
  const share = join(base, "share");
  const entries = await readdir(share);
  for (const subdir of ["", "mysql", ...entries.filter(name => /^mysql-\d/.test(name))]) {
    const messages = join(share, subdir);
    try { await access(join(messages, "english", "errmsg.sys")); return {binary, messages}; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  throw new Error("MySQL message resources missing from " + share);
}
