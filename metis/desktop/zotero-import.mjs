import {spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {uuid} from "../service/errors.mjs";
import {replaceProfileFile} from "./profile.mjs";

const script = fileURLToPath(new URL("../importers/zotero.py", import.meta.url));

function runImporter(executable, args, {token, signal, progress} = {}) {
  const source = executable ? [] : process.platform === "win32" ? ["-3", script] : [script];
  const binary = executable ?? (process.platform === "win32" ? "py" : "python3");
  return new Promise((resolve, reject) => {
    const worker = spawn(binary, [...source, ...args], {signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: {
      ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", METIS_TOKEN: token ?? "",
      no_proxy: "127.0.0.1,localhost,::1", NO_PROXY: "127.0.0.1,localhost,::1"
    }});
    let report, failure, problem = "", issuesOmitted = 0;
    const issues = [];
    worker.on("error", error => { failure = error; });
    worker.stderr.on("data", bytes => { problem = (problem + bytes).slice(-3000); });
    const lines = createInterface({input: worker.stdout});
    lines.on("line", line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== "object") return;
      if (typeof event.skipped === "string" || typeof event.failed === "string") {
        if (issues.length < 100) issues.push(event);
        else issuesOmitted++;
      } else if (Number.isSafeInteger(event.progress)) progress?.(event.progress);
      else if (Array.isArray(event.libraries) || Number.isSafeInteger(event.accepted)) report = event;
    });
    worker.once("close", code => {
      lines.close();
      if (signal?.aborted) return resolve({cancelled: true, issues, issuesOmitted});
      if (failure?.code === "ENOENT") return reject(new Error("The Zotero importer could not start."));
      if (report && [0, 1].includes(code)) return resolve({...report, issues, issuesOmitted});
      const explanation = problem.trim().split("\n").at(-1);
      reject(new Error(explanation ? "The Zotero importer stopped. " + explanation : "The Zotero importer stopped before reporting its result."));
    });
  });
}

export function zoteroImport(home, executable) {
  const indexFile = join(home, "zotero-imports.json");
  const folders = new Set();
  let source, running;
  async function identities() {
    try { return JSON.parse(await readFile(indexFile, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  }
  return {
    async select(file) {
      if (running) throw new Error("Finish the current Zotero import first.");
      const path = await realpath(file);
      const result = await runImporter(executable, [path, "--list-libraries"], {signal: AbortSignal.timeout(15000)});
      if (result.cancelled) throw new Error("Reading the Zotero profile timed out.");
      const libraries = result.libraries.filter(entry => Number.isSafeInteger(entry.id) && typeof entry.type === "string");
      if (!libraries.length) throw new Error("The selected profile contains no Zotero libraries.");
      const key = createHash("sha256").update(path).digest("hex");
      const saved = await identities();
      source = {path, key, libraries};
      folders.clear();
      return {path, libraries, origin: saved[key] ?? randomUUID()};
    },
    folder(path) {
      if (!source || running) throw new Error("Open a Zotero profile before choosing attachment folders.");
      folders.add(path);
      return path;
    },
    async run({origin, library, linkedRoot, mappings, dryRun}, destination, token, api, progress) {
      if (running || !source?.libraries.some(entry => entry.id === library)) throw new Error("Choose a Zotero library to import.");
      uuid(origin);
      if ((linkedRoot && !folders.has(linkedRoot)) || !Array.isArray(mappings) || mappings.length > 30 ||
          mappings.some(mapping => typeof mapping?.recorded !== "string" || !mapping.recorded.trim() ||
            mapping.recorded.length > 2048 || mapping.recorded.includes("\0") || !folders.has(mapping.folder))) {
        throw new Error("Choose the attachment folders and enter each recorded path.");
      }
      const args = [source.path, "--origin", origin, "--library", String(library), "--destination", destination, "--api", api, "--progress"];
      if (linkedRoot) args.push("--linked-root", linkedRoot);
      for (const {recorded, folder} of mappings) args.push("--map-linked-root", recorded.trim(), folder);
      if (args.join(" ").length > 14000) throw new Error("Use fewer attachment path mappings in this import.");
      if (dryRun === true) args.push("--dry-run");
      const controller = running = new AbortController();
      try {
        if (dryRun !== true) {
          const saved = await identities();
          if (saved[source.key] !== origin) await replaceProfileFile(indexFile, {...saved, [source.key]: origin});
        }
        if (controller.signal.aborted) return {cancelled: true, issues: [], issuesOmitted: 0};
        return await runImporter(executable, args, {token: dryRun === true ? undefined : token, signal: controller.signal, progress});
      } finally { running = null; }
    },
    cancel() { running?.abort(); }
  };
}
