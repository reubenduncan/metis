import {randomBytes, randomUUID} from "node:crypto";
import {writeFile} from "node:fs/promises";
const path = process.argv[2] ?? new URL(".env", import.meta.url);
const secret = () => randomBytes(32).toString("hex");
await writeFile(path, [
  "METIS_LIBRARY_ID=" + randomUUID(), "METIS_TOKEN=" + secret(),
  "METIS_DB_PASSWORD=" + secret(), ""
].join("\n"), {mode: 0o600, flag: "wx"});
console.log("Created private installation settings.");
