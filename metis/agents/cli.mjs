#!/usr/bin/env node
import {createReadStream, createWriteStream} from "node:fs";
import {readFile, stat} from "node:fs/promises";
import {stdin} from "node:process";
import {text} from "node:stream/consumers";
import {pipeline} from "node:stream/promises";
import {parseArgs} from "node:util";
import {parse} from "yaml";
import {libraryConnection} from "./connection.mjs";

const methods = ["get", "head", "post", "put", "patch", "delete"];
const options = {
  path: {type: "string", multiple: true}, query: {type: "string", multiple: true},
  header: {type: "string", multiple: true}, json: {type: "string"},
  input: {type: "string"}, output: {type: "string"}, help: {type: "boolean"}, list: {type: "boolean"}
};

function argumentsFor(allowed, values, kind) {
  const supplied = new Map();
  for (const entry of values ?? []) {
    const equals = entry.indexOf("=");
    const name = entry.slice(0, equals);
    if (equals < 1 || !allowed.some(param => param.name === name) || supplied.has(name)) {
      throw new Error(`Use a documented --${kind} name=value once per parameter.`);
    }
    supplied.set(name, entry.slice(equals + 1));
  }
  for (const {name, required} of allowed) {
    if (required && !supplied.has(name)) throw new Error(`Pass --${kind} ${name}=value.`);
  }
  return supplied;
}

async function run() {
  const {values, positionals: [name, ...extra]} = parseArgs({options, allowPositionals: true});
  const spec = parse(await readFile(new URL("../openapi.yaml", import.meta.url), "utf8"));
  const operations = new Map();
  for (const [path, endpoint] of Object.entries(spec.paths)) {
    for (const method of methods) {
      const operation = endpoint[method];
      if (operation) operations.set(operation.operationId, {method: method.toUpperCase(), path, endpoint, operation});
    }
  }
  if (extra.length || (name && !operations.has(name))) throw new Error("Choose one operation from metis --list.");
  if (values.list) {
    for (const [id, {method, path}] of operations) console.log(`${id}\t${method} ${path}`);
    return;
  }
  if (!name) {
    console.log("Usage: metis <operationId> [--path name=value] [--query name=value] [--header name=value]\n" +
      "       [--json file|- | --input file|-] [--output file]\n" +
      "Use --list to discover operations or <operationId> --help for its parameters.\n" +
      "Set METIS_API_ORIGIN, METIS_LIBRARY_ID, and METIS_TOKEN to connect.");
    return;
  }

  const {method, path, endpoint, operation} = operations.get(name);
  function resolve(object) {
    if (!object?.$ref) return object;
    const [, , group, id] = object.$ref.split("/");
    return spec.components[group][id];
  }
  const parameters = new Map();
  for (const ref of [...(endpoint.parameters ?? []), ...(operation.parameters ?? [])]) {
    const param = resolve(ref);
    parameters.set(param.in + "/" + param.name, param);
  }
  const request = resolve(operation.requestBody);
  const contentType = Object.keys(request?.content ?? {})[0];
  if (values.help) {
    console.log(`${name}\t${method} ${path}`);
    if (operation.description) console.log(operation.description);
    for (const param of parameters.values()) {
      console.log(`  --${param.in} ${param.name}=value${param.required ? " (required)" : ""}`);
    }
    if (contentType) console.log(`  --${contentType === "application/json" ? "json" : "input"} file|- (${contentType})`);
    return;
  }

  const {base, authorization} = libraryConnection({origin: process.env.METIS_API_ORIGIN,
    library: process.env.METIS_LIBRARY_ID, token: process.env.METIS_TOKEN});
  const params = kind => argumentsFor([...parameters.values()].filter(param => param.in === kind), values[kind], kind);
  const pathValues = params("path");
  const url = new URL(base + path.replace(/\{([^}]+)\}/g, (_, key) => {
    const value = pathValues.get(key);
    if (!value || value === "." || value === "..") throw new Error(`Invalid --path ${key}.`);
    return encodeURIComponent(value);
  }));
  url.search = new URLSearchParams(params("query")).toString();
  const headers = new Headers(params("header"));
  headers.set("Authorization", authorization);
  let body;
  if (contentType === "application/json" && values.json && !values.input) {
    const input = values.json === "-" ? await text(stdin) : await readFile(values.json, "utf8");
    body = JSON.stringify(JSON.parse(input));
  } else if (contentType && contentType !== "application/json" && values.input && !values.json) {
    if (values.input !== "-" && !headers.has("Content-Length")) {
      const input = await stat(values.input);
      if (input.isFile()) headers.set("Content-Length", String(input.size));
    }
    body = values.input === "-" ? stdin : createReadStream(values.input);
  } else if (request?.required || values.json || values.input) {
    throw new Error(`Check the request body options for ${name} --help.`);
  }
  if (body !== undefined) headers.set("Content-Type", contentType);
  const response = await fetch(url, {method, headers, body, redirect: "error",
    signal: AbortSignal.timeout(120_000), ...(typeof body === "object" && {duplex: "half"})});
  const json = response.headers.get("content-type")?.split(";", 1)[0] === "application/json";
  if (!response.ok) {
    const result = json && response.body ? await response.json() : {};
    if (!json) await response.body?.cancel();
    const error = new Error(result.error ?? `Metis returned HTTP ${response.status}.`);
    error.status = response.status;
    error.details = result.details;
    error.retryAfter = response.headers.get("retry-after") ?? undefined;
    throw error;
  }
  const output = values.output ? createWriteStream(values.output) : process.stdout;
  await pipeline(response.body ?? [JSON.stringify({status: response.status, headers: Object.fromEntries(response.headers)}) + "\n"], output);
}

try { await run(); }
catch (error) {
  console.error(JSON.stringify({error: error.message, status: error.status, details: error.details, retryAfter: error.retryAfter}));
  process.exitCode = 1;
}
