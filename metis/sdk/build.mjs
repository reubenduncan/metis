import {execFileSync} from "node:child_process";
import {appendFile, chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import openapiTS, {astToString} from "openapi-typescript";
import ts from "typescript";
import {parse} from "yaml";

const target = process.argv[2] ?? "all";
if (!["all", "typescript", "python"].includes(target)) throw new Error("Expected typescript, python, or all");
const schema = new URL("../openapi.yaml", import.meta.url);
const license = new URL("../../COPYING", import.meta.url);
const destination = fileURLToPath(new URL("../build/sdks", import.meta.url));
const {version, engines, dependencies, devDependencies} = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const scratch = await mkdtemp(join(tmpdir(), "metis-sdk-"));
await mkdir(destination, {recursive: true});

try {
  if (target !== "python") {
    const output = join(scratch, "typescript");
    await mkdir(output);
    const declarations = await openapiTS(schema, {transform(object) {
      if (object.format === "binary") return ts.factory.createTypeReferenceNode("Blob");
    }});
    await writeFile(join(output, "schema.d.ts"), astToString(declarations));
    await cp(new URL("./typescript/index.d.ts", import.meta.url), join(output, "index.d.ts"));
    await build({entryPoints: [fileURLToPath(new URL("./typescript/index.mjs", import.meta.url))],
      bundle: true, format: "esm", packages: "external", outfile: join(output, "index.js")});
    const cli = join(output, "bin", "metis.mjs");
    await build({entryPoints: [fileURLToPath(new URL("../agents/cli.mjs", import.meta.url))], platform: "node",
      bundle: true, format: "esm", packages: "external", outfile: cli});
    await chmod(cli, 0o755);
    await cp(schema, join(output, "openapi.yaml"));
    await cp(license, join(output, "LICENSE"));
    await writeFile(join(output, "package.json"), JSON.stringify({
      name: "@metis-reference/client", version, type: "module", license: "AGPL-3.0-only", engines,
      bin: {metis: "./bin/metis.mjs"},
      exports: {".": {types: "./index.d.ts", import: "./index.js"}},
      dependencies: {"openapi-fetch": devDependencies["openapi-fetch"], yaml: dependencies.yaml}
    }, null, 2));
    execFileSync(process.execPath, [process.env.npm_execpath, "pack", "--pack-destination", destination],
      {cwd: output, stdio: "inherit"});
  }
  if (target !== "typescript") {
    const output = join(scratch, "python");
    const clientSchema = parse(await readFile(schema, "utf8"));
    // The Python generator treats outbound webhook handlers as API client methods.
    delete clientSchema.webhooks;
    const clientSpec = join(scratch, "openapi-client.json");
    await writeFile(clientSpec, JSON.stringify(clientSchema));
    const log = execFileSync("uvx", ["--from", "openapi-generator-cli==7.21.0", "openapi-generator-cli", "generate",
      "-i", clientSpec, "-g", "python", "-o", output,
      "--git-user-id", "reubenduncan", "--git-repo-id", "metis",
      "--global-property", "apiTests=false,modelTests=false,apiDocs=false,modelDocs=false",
      "--additional-properties", `packageName=metis_client,packageVersion=${version},disallowAdditionalPropertiesIfNotPresent=false`
    ], {encoding: "utf8"});
    for (const line of log.split("\n")) if (/\b(?:ERROR|WARN)\b/.test(line)) console.error(line);
    await cp(new URL("./python/connection.py", import.meta.url), join(output, "metis_client", "connection.py"));
    await cp(new URL("./python/change_watch.py", import.meta.url), join(output, "metis_client", "change_watch.py"));
    await appendFile(join(output, "metis_client", "__init__.py"),
      "\nfrom metis_client.connection import connect\nfrom metis_client.change_watch import watch_changes\n");
    await cp(license, join(output, "LICENSE"));
    execFileSync("uv", ["build", "--wheel", "--out-dir", destination, output], {stdio: "inherit"});
  }
} finally {
  await rm(scratch, {recursive: true, force: true});
}
