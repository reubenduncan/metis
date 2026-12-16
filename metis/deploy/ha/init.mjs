import {randomBytes} from "node:crypto";
import {writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";

const path = process.argv[2] ?? fileURLToPath(new URL("../.env.ha", import.meta.url));
const variables = ["SQL_PASSWORD", "SUPERUSER_PASSWORD", "REPLICATION_PASSWORD", "OBJECT_PASSWORD", "WEST_TOKEN", "EAST_TOKEN"];
const values = variables.map(name => "METIS_HA_" + name + "=" + randomBytes(32).toString("hex"));
await writeFile(path, values.join("\n") + "\n", {flag: "wx", mode: 0o600});
console.log(path);
