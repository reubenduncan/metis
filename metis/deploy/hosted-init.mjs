import {randomBytes, randomUUID} from "node:crypto";
import {writeFile} from "node:fs/promises";

const path = process.argv[2] ?? new URL(".env.hosted", import.meta.url);
const secret = () => randomBytes(32).toString("hex");
await writeFile(path, [
  ...["DIRECTORY", "WEST", "EAST"].map(shard => "METIS_" + shard + "_PASSWORD=" + secret()),
  ...["WEST", "EAST"].flatMap(shard => [
    "METIS_" + shard + "_LIBRARY=" + randomUUID(),
    "METIS_" + shard + "_OWNER_TOKEN=" + secret()
  ]),
  "METIS_HOSTED_ADMIN_TOKEN=" + secret(),
  ""
].join("\n"), {mode: 0o600, flag: "wx"});
console.log("Created private hosted deployment settings.");
