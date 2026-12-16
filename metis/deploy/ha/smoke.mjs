import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once, on} from "node:events";
import {chmod, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {request as streamRequest} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {WebSocket} from "ws";
import * as Y from "yjs";
import {buildRevisionHeader} from "../../service/build-revision.mjs";
import {maxChangeWaitSeconds} from "../../service/changes.mjs";
import {regionalAttachmentProbe} from "../regions/attachment-replicas.mjs";
import {regionalDependencyProbe} from "../regions/dependencies.mjs";
import {regionalDrill} from "../regions/drill.mjs";
import {openAgentProbe} from "../regions/mcp-probe.mjs";

const execute = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "metis-ha-"));
const envFile = join(root, "credentials.env");
const project = "metis-ha-check-" + randomBytes(5).toString("hex");
const definition = fileURLToPath(new URL("../hosted-ha.compose.yaml", import.meta.url));
const composeFiles = ["-f", definition];
const edgeTlsPem = process.env.METIS_HA_EDGE_TLS_PEM;
const edgeProtocol = edgeTlsPem ? "https" : "http";
const composeEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("METIS_HA_")));
const suppliedImage = process.env.METIS_HA_IMAGE;
const appImage = suppliedImage || project + "-api";
composeEnv.METIS_HA_APP_IMAGE = appImage;
composeEnv.METIS_HA_APP_PULL_POLICY = suppliedImage ? "never" : "missing";
composeEnv.METIS_HA_PORT = "";
composeEnv.METIS_HA_SECONDARY_PORT = "";
composeEnv.METIS_HA_EDGE_PORT = "";
composeEnv.METIS_HA_EAST_EDGE_PORT = "";
composeEnv.METIS_MCP_ORIGIN = "";
composeEnv.METIS_HA_RESEARCH_URL = "http://127.0.0.1:8092/chat/completions";
composeEnv.METIS_HA_RESEARCH_MODEL = "metis-regional-research-fixture";
composeEnv.METIS_HA_METRICS_PORT = "9093";
composeEnv.METIS_HA_METRICS_TOKEN = randomBytes(32).toString("hex");
composeEnv.METIS_HA_LINK_DELAY_MS = process.env.METIS_HA_LINK_DELAY_MS || "30";
const sockets = new Set();

async function compose(args, env = {}) {
  const {stdout} = await execute("docker", ["compose", "--progress", "plain",
    "-p", project, "--env-file", envFile, ...composeFiles, "--profile", "regional", ...args],
  {env: {...composeEnv, ...env}, timeout: 300000, maxBuffer: 4 * 1024 * 1024});
  return stdout.trim();
}

async function configureEdgeTls() {
  if (!edgeTlsPem) return;
  const config = join(root, "edge.cfg");
  const pem = join(root, "edge.pem");
  const override = join(root, "edge-tls.json");
  const cleartext = await readFile(new URL("./edge.cfg", import.meta.url), "utf8");
  await writeFile(config, cleartext.replace(/^( *bind :808[01])\r?$/gm, "$1 ssl crt /etc/metis-ha/edge.pem alpn h2,http/1.1"));
  await writeFile(pem, await readFile(edgeTlsPem));
  // The fixture directory is private on the host. HAProxy reads only the mounted files as its container user.
  await Promise.all([chmod(config, 0o644), chmod(pem, 0o644)]);
  const volumes = [
    {type: "bind", source: config, target: "/usr/local/etc/haproxy/haproxy.cfg", read_only: true},
    {type: "bind", source: pem, target: "/etc/metis-ha/edge.pem", read_only: true}
  ];
  await writeFile(override, JSON.stringify({services: {edge: {volumes}}}));
  composeFiles.push("-f", override);
}

async function assertAppImage(container, imageId) {
  const {stdout} = await execute("docker", ["container", "inspect", "--format", "{{.Image}}", container], {timeout: 10000});
  assert.equal(stdout.trim(), imageId, "The fixture must run the same server image throughout the drill");
}

async function provision(shard, id, token, command = ["exec", "-T"]) {
  await compose([...command, "-e", "METIS_TOKEN", "api", "node", "service/hosted.mjs", "provision", id, shard],
    {METIS_TOKEN: token});
}

async function proxyCommand(service, command) {
  const response = await compose(["exec", "-T", service, "sh", "-c", `printf '%s\n' "$1" | nc -w 3 127.0.0.1 19999`, "sh", command]);
  assert.equal(response, "", "The proxy rejected a fixture routing change");
}

async function eventually(name, check, seconds = 55, signal) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(350, undefined, {signal});
  }
  throw new Error("Timed out " + name);
}

async function scrape(service) {
  return compose(["exec", "-T", service, "node", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    const response = await fetch('http://127.0.0.1:' + process.env.METIS_METRICS_PORT + '/metrics', {
      signal: AbortSignal.timeout(3000), headers: {authorization: 'Bearer ' + process.env.METIS_METRICS_TOKEN}
    });
    assert.equal(response.status, 200);
    process.stdout.write(await response.text());
  `]);
}

function sample(metrics, selector) {
  const line = metrics.split("\n").find(line => line.startsWith(selector + " "));
  const value = Number(line?.slice(selector.length + 1));
  assert.ok(Number.isFinite(value), "Missing metric " + selector);
  return value;
}

async function restoreObjectStore(service, endpoint) {
  await compose(["start", service]);
  await eventually("waiting for " + service + " to respond through the surviving gateway", async () =>
    await compose(["exec", "-T", "api-secondary", "node", "-e", `
      fetch(process.env[process.argv[1]] + '/health/live', {signal: AbortSignal.timeout(1500)})
        .then(async response => { await response.body?.cancel(); console.log(response.ok); })
        .catch(() => console.log(false));
    `, endpoint]) === "true", 15);
}

async function patroniStatus(name, path, observer = "api") {
  const code = await compose(["exec", "-T", observer, "node", "-e",
    "fetch(process.argv[1], {signal: AbortSignal.timeout(1200)}).then(r => console.log(r.status)).catch(() => console.log(0))",
    "http://" + name + ":8008/" + path]);
  return Number(code);
}

async function fencedInside(name) {
  const role = await compose(["exec", "-T", name, "sh", "-c", `
    role=$(psql -U postgres -h /tmp -qAtX -d postgres -c 'SELECT pg_is_in_recovery()' 2>/dev/null) || role=stopped
    printf '%s' "$role"
  `]);
  assert.ok(["f", "t", "stopped"].includes(role), "Unexpected local PostgreSQL state");
  return role !== "f";
}

async function primary(scope, observer) {
  const names = ["a", "b", "c"].map(suffix => scope + "-" + suffix);
  const checks = await Promise.all(names.map(name => patroniStatus(name, "primary", observer)));
  const leaders = names.filter((_, index) => checks[index] === 200);
  assert.ok(leaders.length <= 1, "More than one writable " + scope + " primary");
  return leaders[0];
}

async function connect(origin, scope, token, path, cursor) {
  const url = new URL("/v1/libraries/" + scope + path, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  const messages = on(socket, "message", {signal: AbortSignal.timeout(75000), close: ["close"]});
  const closed = once(socket, "close", {signal: AbortSignal.timeout(75000)});
  // Failure to connect is handled by the opening promise.
  closed.catch(() => {});
  await once(socket, "open", {signal: AbortSignal.timeout(5000)});
  socket.send(JSON.stringify({type: "auth", token, after: cursor}));
  async function frame(type) {
    for (;;) {
      const {value, done} = await messages.next();
      if (done) throw new Error("Connection closed before " + type);
      const message = JSON.parse(value[0].toString());
      if (message.type === type) return message;
    }
  }
  return {socket, frame, closed};
}

async function init() {
  await execute(process.execPath, [fileURLToPath(new URL("./init.mjs", import.meta.url)), envFile]);
  await configureEdgeTls();
  console.log("Starting the isolated HA fixture");
  if (suppliedImage) await execute("docker", ["image", "inspect", appImage], {timeout: 10000});
  await compose(["build", "directory-a", ...(suppliedImage ? [] : ["api"])]);
  const {stdout} = await execute("docker", ["image", "inspect", "--format", "{{.Id}}\n{{json .Config.Labels}}", appImage], {timeout: 10000});
  const [imageId, labels] = stdout.trim().split("\n");
  const buildRevision = JSON.parse(labels)?.["org.opencontainers.image.revision"] || undefined;
  await compose(["up", "-d", "router", "east", "objects", "objects-secondary", "objects-tertiary"]);
  await compose(["run", "--rm", "--no-deps", "db-init"]);
  await compose(["run", "--rm", "--no-deps", "api", "node", "service/hosted.mjs", "migrate"]);
  const env = Object.fromEntries((await readFile(envFile, "utf8")).trim().split("\n").map(line => line.split("=")));
  const west = {id: randomUUID(), token: env.METIS_HA_WEST_TOKEN};
  const east = {id: randomUUID(), token: env.METIS_HA_EAST_TOKEN};
  for (const [shard, {id, token}] of [["west", west], ["east", east]]) {
    await provision(shard, id, token, ["run", "--rm", "--no-deps"]);
  }
  // Keep both placements while putting east on an earlier schema before startup.
  await compose(["run", "--rm", "--no-deps", "api", "node", "--input-type=module", "-e", `
    import {database} from "./service/database.mjs";
    const east = database(process.env.METIS_EAST_URL);
    try {
      await east.migrate.down();
      await east.migrate.down();
    } finally { await east.destroy(); }
  `]);
  await compose(["up", "-d", "--no-deps", "edge"]);
  const edge = edgeProtocol + "://" + await compose(["port", "edge", "8080"]);
  const eastEdge = edgeProtocol + "://" + await compose(["port", "edge", "8081"]);
  composeEnv.METIS_MCP_ORIGIN = edge;
  await compose(["up", "-d", "--wait", "api"]);
  await assertAppImage(await compose(["ps", "-q", "api"]), imageId);
  const http = "http://" + await compose(["port", "api", "8091"]);
  async function shardStatus(shard) {
    const response = await fetch(http + "/ready/shards/" + shard, {signal: AbortSignal.timeout(5000)});
    await response.body?.cancel();
    return response.status;
  }
  assert.deepEqual(await Promise.all(["west", "east"].map(shardStatus)), [200, 503]);
  async function librarySession({id, token}) {
    return fetch(http + "/v1/libraries/" + id + "/session", {
      headers: {authorization: "Bearer " + token}, signal: AbortSignal.timeout(5000)
    });
  }
  const [serving, restricted] = await Promise.all([librarySession(west), librarySession(east)]);
  assert.equal(serving.status, 200);
  assert.equal((await serving.json()).role, "owner");
  assert.equal(restricted.status, 503);
  assert.equal(restricted.headers.get("retry-after"), "1");
  await restricted.body?.cancel();
  await compose(["run", "--rm", "--no-deps", "api", "node", "service/hosted.mjs", "migrate"]);
  await eventually("waiting for the candidate to admit the migrated east shard", async () => await shardStatus("east") === 200, 15);
  const upgraded = await librarySession(east);
  assert.equal(upgraded.status, 200);
  assert.equal((await upgraded.json()).role, "owner");
  console.log(JSON.stringify({olderShardWithheld: true, neighboringShardServedTraffic: true, admittedAfterMigration: true}));
  await compose(["exec", "-T", "api", "node", "--input-type=module", "-e", `
    import {S3Client, CreateBucketCommand} from "@aws-sdk/client-s3";
    for (const endpoint of [process.env.METIS_OBJECT_ENDPOINT, process.env.METIS_OBJECT_SECONDARY_ENDPOINT,
      process.env.METIS_OBJECT_TERTIARY_ENDPOINT]) {
      const client = new S3Client({region: "us-east-1", endpoint, forcePathStyle: true});
      try { await client.send(new CreateBucketCommand({Bucket: "metis-attachments"})); }
      finally { client.destroy(); }
    }
  `]);
  return {http, edge, eastEdge, west, east, fixtureEnv: env, imageId, buildRevision};
}

async function verifyRegionalDeployment({fixtureEnv, imageId}) {
  const regionalDefinition = fileURLToPath(new URL("../hosted-region.compose.yaml", import.meta.url));
  const topologyPath = join(root, "regional-stack-topology.json");
  const networkOverride = join(root, "regional-stack-network.json");
  const topology = JSON.parse(await readFile(new URL("./topology.json", import.meta.url), "utf8"));
  await writeFile(topologyPath, JSON.stringify({...topology, shards: topology.shards.filter(({id}) => id === "west")}));
  // Attach both app projects to the disposable fixture's SQL and S3 network.
  await writeFile(networkOverride, JSON.stringify({
    services: {
      api: {networks: ["default", "fixture"], pull_policy: "never"},
      worker: {networks: ["default", "fixture"], pull_policy: "never"}
    },
    networks: {fixture: {external: true, name: project + "_default"}}
  }));
  const runtimePath = join(root, "regional-stack.env");
  const sql = "postgresql://metis:" + fixtureEnv.METIS_HA_SQL_PASSWORD + "@router:";
  const literal = "raw-$value # retained";
  await writeFile(runtimePath, [
    "METIS_DIRECTORY_URL=" + sql + "5432/metis?connect_timeout=3",
    "METIS_WEST_URL=" + sql + "5433/metis?connect_timeout=3",
    "METIS_OBJECT_ENDPOINT=http://objects:9000",
    "METIS_OBJECT_SECONDARY_ENDPOINT=http://objects-secondary:9000",
    "METIS_OBJECT_TERTIARY_ENDPOINT=http://objects-tertiary:9000",
    "AWS_ACCESS_KEY_ID=METISHAOBJECTS",
    "AWS_SECRET_ACCESS_KEY=" + fixtureEnv.METIS_HA_OBJECT_PASSWORD,
    "METIS_WORKER_SHARDS=west",
    "METIS_RUNTIME_FIXTURE=" + literal,
    ""
  ].join("\n"), {mode: 0o600});

  async function regionalCompose(region, args, env = {}) {
    const {stdout} = await execute("docker", ["compose", "--progress", "plain", "-p", project + "-app-" + region,
      "--env-file", envFile, "-f", regionalDefinition, "-f", networkOverride, ...args], {
      env: {...composeEnv, METIS_REGION_IMAGE: appImage, METIS_REGION_TOPOLOGY: topologyPath,
        METIS_REGION_RUNTIME_ENV: runtimePath, METIS_REGION_LISTEN_PORT: "", METIS_GATEWAY_REGION: region, ...env},
      timeout: 90000, maxBuffer: 4 * 1024 * 1024
    });
    return stdout.trim();
  }
  const scope = randomUUID(), token = randomBytes(32).toString("hex"), id = randomUUID(), itemPath = "/items/" + id;
  const regions = ["west", "east"];
  try {
    await regionalCompose("west", ["run", "--rm", "--no-deps", "api", "node", "service/hosted.mjs", "migrate"]);
    await regionalCompose("west", ["run", "--rm", "--no-deps", "-e", "METIS_TOKEN", "api", "node", "service/hosted.mjs",
      "provision", scope, "west"], {METIS_TOKEN: token});
    for (const region of regions) {
      await regionalCompose(region, ["up", "-d", "--wait", "--wait-timeout", "35", "api"]);
      await assertAppImage(await regionalCompose(region, ["ps", "-q", "api"]), imageId);
    }
    const [west, east] = await Promise.all(regions.map(async region =>
      "http://" + await regionalCompose(region, ["port", "api", "8091"])));
    assert.equal(await regionalCompose("east", ["exec", "-T", "api", "node", "-p", "process.env.METIS_RUNTIME_FIXTURE"]), literal);
    for (const [region, origin] of [["west", west], ["east", east]]) {
      const ready = await fetch(origin + "/ready/shards/west", {signal: AbortSignal.timeout(5000)});
      assert.equal(ready.status, 200);
      assert.equal(ready.headers.get("x-metis-gateway-region"), region);
      await ready.body?.cancel();
    }

    async function request(origin, path, {method = "GET", body, type = "application/json", key = randomUUID()} = {}) {
      return fetch(origin + "/v1/libraries/" + scope + path, {method, signal: AbortSignal.timeout(8000),
        headers: {authorization: "Bearer " + token, "content-type": type, "idempotency-key": key},
        body: Buffer.isBuffer(body) ? body : JSON.stringify(body)});
    }
    const added = await request(west, itemPath, {method: "PUT", body: {baseRevision: 0, data: {
      type: "report", title: "Reference saved through the regional deployment"
    }}});
    assert.equal(added.status, 200);
    await added.body?.cancel();
    const pdf = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const uploaded = await request(west, itemPath + "/pdf/" + sha256, {method: "PUT", body: pdf, type: "application/pdf"});
    assert.equal(uploaded.status, 201);
    const {revision, cursor} = await uploaded.json();

    const departingFeed = await connect(west, scope, token, "/events", cursor);
    assert.equal((await departingFeed.frame("ready")).cursor, cursor);
    await regionalCompose("west", ["stop", "api"]);
    assert.equal((await departingFeed.closed)[0], 1012);
    const survivingFeed = await connect(east, scope, token, "/events", cursor);
    assert.equal((await survivingFeed.frame("ready")).cursor, cursor);
    const served = await request(east, "/blobs/" + sha256);
    assert.equal(served.status, 200);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), pdf);
    await regionalCompose("east", ["up", "-d", "--wait", "worker"]);
    await assertAppImage(await regionalCompose("east", ["ps", "-q", "worker"]), imageId);
    await eventually("waiting for the separately deployed worker to index the PDF", async () => {
      const results = await request(east, "/search?q=research+sources");
      assert.equal(results.status, 200);
      return (await results.json()).hits.some(hit => hit.itemId === id && hit.sha256 === sha256 && hit.page === 1);
    }, 20);
    const edit = {method: "PATCH", key: randomUUID(), body: {baseRevision: revision, fields: {title: "Edited in the surviving deployment"}}};
    const changed = await request(east, itemPath, edit);
    assert.equal(changed.status, 200);
    const receipt = await changed.json();
    let updates;
    do { updates = await survivingFeed.frame("changes"); }
    while (BigInt(updates.cursor) < BigInt(receipt.cursor));
    assert.deepEqual(updates.changes.filter(change => change.id === id), [receipt]);
    survivingFeed.socket.close();
    await survivingFeed.closed;
    await regionalCompose("west", ["up", "-d", "--wait", "--wait-timeout", "35", "api"]);
    await assertAppImage(await regionalCompose("west", ["ps", "-q", "api"]), imageId);
    const returning = "http://" + await regionalCompose("west", ["port", "api", "8091"]);
    const replayed = await request(returning, itemPath, edit);
    assert.equal(replayed.status, 200);
    assert.deepEqual(await replayed.json(), receipt);
    const restored = await request(returning, itemPath);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).data.title, edit.body.fields.title);
    console.log(JSON.stringify({regionalProjects: regions.length, liveFeedResumedAfterStop: true,
      sharedAttachmentVerified: true, survivingWorkerIndexedPdf: true,
      writeReceiptPreservedAfterRestart: true}));
  } finally {
    for (const result of await Promise.allSettled(regions.map(region => regionalCompose(region, ["down"])))) {
      if (result.status === "rejected") {
        console.error("Regional app fixture cleanup failed", result.reason.message);
        process.exitCode = 1;
      }
    }
  }
}

async function regionalResearch({edge, secondary, buildRevision}) {
  const scope = randomUUID(), token = randomBytes(32).toString("hex"), itemId = randomUUID(), jobId = randomUUID();
  await provision("west", scope, token);
  const primaryWorker = project + "-research-west", survivingWorker = project + "-research-east";
  const modelFile = fileURLToPath(new URL("./research-model.mjs", import.meta.url));
  const modelLogs = name => execute("docker", ["logs", name], {env: composeEnv, timeout: 5000}).then(({stdout}) =>
    stdout.split("\n").filter(line => line === "Research fixture received the PDF passage").length);
  const start = (service, name, behaviour) => compose(["run", "-d", "--rm", "--no-deps", "--name", name,
    "-e", "METIS_WORKER_SHARDS=west", "-e", "METIS_WORKER_CONCURRENCY=1", "-e", "METIS_HA_RESEARCH_BEHAVIOUR=" + behaviour,
    "-v", modelFile + ":/etc/metis/research-model.mjs:ro", service, "node", "--import", "/etc/metis/research-model.mjs", "service/worker.mjs"]);

  async function request(origin, path, {method = "GET", body, key = randomUUID(), status = 200, region = "west", credential = token,
    filename, recoverySignal} = {}) {
    const timeout = AbortSignal.timeout(6000);
    const signal = recoverySignal ? AbortSignal.any([timeout, recoverySignal]) : timeout;
    const response = await fetch(origin + "/v1/libraries/" + scope + path, {method, signal,
      headers: {authorization: "Bearer " + credential, "idempotency-key": key,
        ...(filename && {"x-metis-filename": encodeURIComponent(filename)}),
        "content-type": Buffer.isBuffer(body) ? "application/pdf" : "application/json"},
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body)}).catch(error => {
      recoverySignal?.throwIfAborted();
      if (!recoverySignal) throw error;
      return null;
    });
    if (!response) return null;
    if (recoverySignal && [502, 503, 504].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (response.status !== status) assert.fail(`${method} ${path} returned HTTP ${response.status}. ${await response.text()}`);
    assert.equal(response.headers.get("x-metis-gateway-region"), region);
    if (buildRevision) assert.equal(response.headers.get(buildRevisionHeader), buildRevision);
    return response.json();
  }

  const pdf = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const itemPath = "/items/" + itemId, jobPath = "/jobs/" + jobId;
  const importPath = `/pdf-imports/${itemId}/${sha256}`;
  const upload = {method: "PUT", key: randomUUID(), body: pdf, filename: "Regional research canary.pdf", status: 201};
  const annotationPath = itemPath + "/annotations?" + new URLSearchParams({attachment: sha256, page: "1"});
  const saveEvidence = {method: "POST", key: randomUUID(), body: {findingIndex: 0, evidenceIndex: 0}};
  const submit = {method: "POST", key: jobId, status: 202, body: {mode: "summarise", question: "How does Zotero help with research sources?",
    sources: [{itemId, sha256, pageRange: {from: 1, to: 1}}]}};
  const imported = await request(edge, importPath, upload);
  assert.deepEqual(imported, {id: itemId, revision: 1, sha256, cursor: "1", attached: true});
  const {token: reader} = await request(edge, "/members", {method: "POST", status: 201,
    body: {name: "Regional research evidence reader", role: "reader", expiresAt: Date.now() + 600_000}});
  const queued = await request(edge, "/jobs", submit);
  assert.equal(queued.state, "queued");
  await start("api", primaryWorker, "hold");
  await eventually("waiting for the primary worker to reach model inference", async () => await modelLogs(primaryWorker) === 1, 30);
  const running = await request(secondary, jobPath, {region: "east"});
  assert.equal(running.state, "running");
  assert.equal(running.attempts, 1);
  await start("api-secondary", survivingWorker, "complete");
  const expectedStates = ["queued", "running", "running", "succeeded"];
  const monitor = new AbortController();
  const recoveryLimitMs = 85_000;
  let completion, completed, saved, evidenceReceipt, report, primaryRequests;
  async function changes(origin, region) {
    const {changes} = await request(origin, "/changes?after=0", {region});
    return changes.filter(change => change.kind === "research-job" && change.id === jobId).map(change => change.state);
  }
  async function verifySavedEvidence(origin, region) {
    const {id, item, attachment, page, revision} = saved;
    const options = {region, credential: reader};
    const record = await request(origin, itemPath, options);
    assert.equal(record.revision, imported.revision);
    assert.deepEqual(record.data, {id: itemId, type: "document", title: "Regional research canary",
      attachments: [{sha256, name: upload.filename, size: pdf.length, contentType: "application/pdf"}]});
    assert.deepEqual(await request(origin, "/receipts/" + upload.key, {region}), imported);
    const anchor = {findingIndex: 0, evidenceIndex: 0, id, item, attachment, page, revision};
    assert.deepEqual(await request(origin, jobPath, options), {...completed, savedEvidence: [anchor]});
    const link = itemPath + "/link?" + new URLSearchParams({attachment, annotation: id});
    assert.deepEqual(await request(origin, link, options), {id: item, matchedBy: "annotation", attachmentAvailable: true,
      annotation: {id, page}});
    assert.deepEqual(await request(origin, annotationPath + "&focus=" + id, options),
      {annotations: [saved], next: null, focusedAnnotation: saved});
    assert.deepEqual(await request(origin, "/receipts/" + saveEvidence.key, {region}), evidenceReceipt);
  }
  return {
    stopMonitoring: () => monitor.abort(),
    async killPrimary() {
      assert.equal((await request(secondary, jobPath, {region: "east"})).attempts, 1);
      primaryRequests = await modelLogs(primaryWorker);
      assert.equal(primaryRequests, 1);
      assert.equal(await modelLogs(survivingWorker), 0, "The surviving worker ran while the primary lease was active");
      const stoppedAt = performance.now();
      await execute("docker", ["kill", "--signal", "SIGKILL", primaryWorker], {env: composeEnv, timeout: 10000});
      completion = eventually("waiting for the surviving worker to recover the expired research lease", async () => {
        const job = await request(secondary, jobPath, {region: "east", recoverySignal: monitor.signal});
        if (!job) return null;
        assert.notEqual(job.state, "failed", job.error);
        if (job.state === "succeeded") return {job, recoveryMs: Math.round(performance.now() - stoppedAt)};
      }, (recoveryLimitMs - (performance.now() - stoppedAt)) / 1000, monitor.signal);
      completion.catch(() => {});
    },
    async verifySurvivor() {
      const {job, recoveryMs} = await completion;
      completed = job;
      assert.ok(recoveryMs <= recoveryLimitMs, "Research recovery exceeded the fixture deadline");
      assert.equal(completed.attempts, 2);
      assert.equal(completed.result.model, composeEnv.METIS_HA_RESEARCH_MODEL);
      const inferenceRequests = primaryRequests + await modelLogs(survivingWorker);
      assert.equal(inferenceRequests, 2);
      report = {recoveryMs, attempts: completed.attempts, inferenceRequests};
      assert.deepEqual(await request(edge, importPath, {...upload, region: "east"}), imported);
      assert.deepEqual(completed.input.sources, [{itemId, sha256, pageRange: {from: 1, to: 1}, revision: imported.revision,
        title: "Regional research canary"}]);
      const [finding] = completed.result.findings;
      const [evidence] = finding.evidence;
      assert.deepEqual({itemId: evidence.itemId, sha256: evidence.sha256, page: evidence.page, quote: evidence.quote, method: evidence.method},
        {itemId, sha256, page: 1, quote: "your research sources.", method: "pdf-text"});
      assert.deepEqual(await request(edge, "/jobs", {...submit, region: "east"}), completed);
      assert.deepEqual(await changes(secondary, "east"), expectedStates);
      evidenceReceipt = await request(edge, jobPath + "/annotations", {...saveEvidence, region: "east"});
      const {annotations: [note]} = await request(secondary, annotationPath, {region: "east"});
      assert.equal(note.id, evidenceReceipt.id);
      assert.deepEqual(note.researchEvidence, {jobId, findingIndex: 0, evidenceIndex: 0, model: completed.result.model,
        method: evidence.method, start: evidence.start, end: evidence.end, quote: evidence.quote});
      saved = note;
      await verifySavedEvidence(edge, "east");
    },
    async verifyReturning(origin) {
      await verifySavedEvidence(origin, "west");
      report.evidenceVerifiedBeforeRouting = true;
    },
    async verifyFailback() {
      await verifySavedEvidence(edge, "west");
      assert.deepEqual(await changes(edge, "west"), expectedStates);
      await execute("docker", ["stop", "--time", "8", survivingWorker], {env: composeEnv, timeout: 15000});
      return {...report, pdfImportReceiptPreserved: true, evidenceNotePreserved: true, evidenceLinkVerified: true, evidenceReceiptPreserved: true};
    }
  };
}

async function verify({http, west, east}) {
  function request(library, path, {method = "GET", body, key = randomUUID()} = {}) {
    return fetch(http + "/v1/libraries/" + library.id + path, {method, signal: AbortSignal.timeout(8000),
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: {authorization: "Bearer " + library.token, "content-type": "application/json", "idempotency-key": key}});
  }
  const gateway = await compose(["ps", "-q", "api"]);
  const item = randomUUID(), note = randomUUID(), receiptKey = randomUUID();
  const blob = Buffer.from("An independently stored attachment");
  const digest = createHash("sha256").update(blob).digest("hex");
  const blobPath = "/blobs/" + digest;
  assert.equal((await request(west, blobPath, {method: "PUT", body: blob})).status, 200);
  const write = {method: "PUT", key: receiptKey,
    body: {baseRevision: 0, data: {type: "book", title: "Acknowledged before failover", attachments: [{sha256: digest}]}}};
  const first = await request(west, "/items/" + item, write);
  assert.equal(first.status, 200);
  const receipt = await first.json();

  const feed = await connect(http, west.id, west.token, "/events", receipt.cursor);
  assert.equal((await feed.frame("ready")).cursor, receipt.cursor);
  const openNote = () => connect(http, west.id, west.token, "/notes/" + note);
  const notes = await openNote();
  assert.equal((await notes.frame("snapshot")).revision, 0);
  const doc = new Y.Doc(), body = doc.getText("body");
  body.insert(0, "Before the primary stopped");
  const sendNote = connection => connection.socket.send(JSON.stringify({type: "update",
    update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")}));
  sendNote(notes);
  assert.equal((await notes.frame("ack")).revision, 1);
  const beforeFailure = await scrape("api");
  assert.equal(sample(beforeFailure, 'metis_websocket_authenticated_connections{channel="events"}'), 1);
  assert.equal(sample(beforeFailure, 'metis_websocket_authenticated_connections{channel="notes"}'), 1);
  assert.ok(sample(beforeFailure, 'metis_database_pool_capacity{pool="directory"}') > 0);
  assert.ok(sample(beforeFailure, 'metis_database_pool_capacity{pool="shard:west"}') > 0);

  const oldWest = await primary("west");
  assert.ok(oldWest);
  const lostWitness = oldWest.replace("west-", "witness-");
  const shardStart = performance.now();
  await compose(["kill", "-s", "SIGKILL", oldWest, lostWitness]);
  const unavailable = await request(west, "/items/" + item);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("retry-after"), "1");
  assert.equal((await request(east, "/items")).status, 200);
  assert.ok([1011, 1012, 1013].includes((await feed.closed)[0]));
  assert.ok([1011, 1012, 1013].includes((await notes.closed)[0]));

  const during = {method: "PATCH", key: randomUUID(),
    body: {baseRevision: 1, fields: {title: "Written after automatic promotion"}}};
  const changed = await eventually("waiting for shard writes", async () => {
    const response = await request(west, "/items/" + item, during);
    assert.ok([200, 503].includes(response.status));
    return response.ok && response.json();
  });
  const shardRecoverySeconds = (performance.now() - shardStart) / 1000;
  assert.equal(BigInt(changed.cursor), BigInt(receipt.cursor) + 1n);
  const promoted = await primary("west");
  assert.ok(promoted && promoted !== oldWest);
  assert.deepEqual(await (await request(west, "/items/" + item, write)).json(), receipt);
  assert.deepEqual(Buffer.from(await (await request(west, blobPath)).arrayBuffer()), blob);

  const resumed = await connect(http, west.id, west.token, "/events", receipt.cursor);
  assert.equal((await resumed.frame("changes")).cursor, changed.cursor);
  const resumedNote = await openNote();
  const snapshot = await resumedNote.frame("snapshot");
  assert.equal(snapshot.revision, 1);
  const fromStandby = new Y.Doc();
  Y.applyUpdate(fromStandby, Buffer.from(snapshot.snapshot, "base64"));
  assert.equal(fromStandby.getText("body").toString(), body.toString());
  body.insert(body.length, " and after it");
  sendNote(resumedNote);
  assert.equal((await resumedNote.frame("ack")).revision, 2);
  const afterPromotion = await scrape("api");
  assert.ok(sample(afterPromotion, 'metis_http_requests_total{route="references",outcome="5xx"}') > 0);
  assert.ok(sample(afterPromotion, 'metis_http_request_duration_seconds_bucket{route="references",le="+Inf"}') > 0);
  assert.equal(sample(afterPromotion, 'metis_websocket_authenticated_connections{channel="events"}'), 1);
  assert.equal(sample(afterPromotion, 'metis_websocket_authenticated_connections{channel="notes"}'), 1);
  for (const channel of ["events", "notes"]) {
    assert.equal([1011, 1012, 1013].reduce((count, code) => count +
      sample(afterPromotion, `metis_websocket_disconnects_total{channel="${channel}",code="${code}"}`), 0), 1);
  }

  await compose(["start", oldWest, lostWitness]);
  await eventually("waiting for the former primary to rejoin as a replica",
    async () => await patroniStatus(oldWest, "replica") === 200);
  assert.equal(await primary("west"), promoted);

  const partitioned = await compose(["ps", "-q", promoted]);
  assert.equal(await fencedInside(promoted), false);
  const partitionStart = performance.now();
  await execute("docker", ["network", "disconnect", project + "_default", partitioned]);
  await eventually("waiting for the isolated primary to fence its SQL endpoint", () => fencedInside(promoted));
  const partitionChange = {method: "PATCH", key: randomUUID(),
    body: {baseRevision: 2, fields: {title: "Written after network isolation"}}};
  const recovered = await eventually("waiting for writes after network isolation", async () => {
    const response = await request(west, "/items/" + item, partitionChange);
    assert.ok([200, 503].includes(response.status));
    return response.ok && response.json();
  });
  const partitionRecoverySeconds = (performance.now() - partitionStart) / 1000;
  assert.equal(BigInt(recovered.cursor), BigInt(changed.cursor) + 1n);
  const partitionLeader = await primary("west");
  assert.ok(partitionLeader && partitionLeader !== promoted);
  assert.ok(await fencedInside(promoted));
  await execute("docker", ["network", "connect", "--alias", promoted, project + "_default", partitioned]);
  await eventually("waiting for the isolated node to rejoin as a replica",
    async () => await patroniStatus(promoted, "replica") === 200);
  assert.equal(await primary("west"), partitionLeader);

  const oldDirectory = await primary("directory");
  assert.ok(oldDirectory);
  const directoryStart = performance.now();
  await compose(["kill", "-s", "SIGKILL", oldDirectory]);
  const readiness = () => fetch(http + "/ready", {signal: AbortSignal.timeout(8000)});
  assert.equal((await readiness()).status, 503);
  await eventually("waiting for the directory", async () => (await readiness()).status === 200);
  const directoryRecoverySeconds = (performance.now() - directoryStart) / 1000;
  const newDirectory = await primary("directory");
  assert.ok(newDirectory && newDirectory !== oldDirectory);
  assert.deepEqual(await (await request(west, "/items/" + item, during)).json(), changed);
  assert.deepEqual(await (await request(west, "/items/" + item, partitionChange)).json(), recovered);
  assert.equal((await request(east, "/items")).status, 200);
  assert.equal(await compose(["ps", "-q", "api"]), gateway);
  await compose(["start", oldDirectory]);
  await eventually("waiting for the former directory writer to rejoin as a replica",
    async () => await patroniStatus(oldDirectory, "replica") === 200);
  assert.equal(await primary("directory"), newDirectory);
  console.log(JSON.stringify({shardRecoverySeconds, partitionRecoverySeconds, directoryRecoverySeconds, acknowledgedReceiptsPreserved: 3,
    liveNoteRevisionsPreserved: 2, originalGateway: true}));
}

async function verifyGatewayShardPath({http, edge, eastEdge, west, east}) {
  const westItem = randomUUID(), eastItem = randomUUID();
  const request = (library, id, {method = "GET", body} = {}) =>
    fetch(`${library.id === east.id ? eastEdge : edge}/v1/libraries/${library.id}/items/${id}`, {method, signal: AbortSignal.timeout(8000),
      headers: {authorization: "Bearer " + library.token,
        ...(body && {"content-type": "application/json", "idempotency-key": randomUUID()})}, body: JSON.stringify(body)});
  async function create(library, id, title) {
    const response = await request(library, id, {method: "PUT", body: {baseRevision: 0, data: {type: "book", title}}});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-metis-gateway-region"), "west");
    return response.json();
  }
  const westReceipt = await create(west, westItem, "Before the shard path broke");
  const eastReceipt = await create(east, eastItem, "On a separate shard");
  const westFeed = await connect(edge, west.id, west.token, "/events", westReceipt.cursor);
  const eastFeed = await connect(eastEdge, east.id, east.token, "/events", eastReceipt.cursor);
  assert.equal((await westFeed.frame("ready")).cursor, westReceipt.cursor);
  assert.equal((await eastFeed.frame("ready")).cursor, eastReceipt.cursor);

  const originalWriter = await primary("west"), originalGateway = await compose(["ps", "-q", "api"]);
  assert.ok(originalWriter && originalGateway);
  const servers = ["west-a", "west-b", "west-c"].map(name => "west/" + name);
  const update = {method: "PATCH", body: {baseRevision: 1, fields: {title: "During the shard path outage"}}};
  const outageStarted = performance.now();
  let pathRecoveryMs, survivingWrite;
  try {
    await proxyCommand("router", [
      ...servers.map(server => `set server ${server} state maint`),
      ...servers.map(server => `shutdown sessions server ${server}`)
    ].join("; "));
    const health = async path => {
      const response = await fetch(http + path, {signal: AbortSignal.timeout(2000)});
      await response.body?.cancel();
      return response.status;
    };
    await eventually("waiting for the west gateway to report its broken shard path", async () => await health("/ready/shards/west") === 503, 10);
    assert.equal(await health("/ready"), 200);
    assert.equal(await health("/ready/shards/east"), 200);
    await eventually("waiting for the edge to move west shard traffic", async () => {
      const response = await request(west, westItem).catch(() => null);
      if (response?.status === 200 && response.headers.get("x-metis-gateway-region") === "east") {
        assert.equal((await response.json()).revision, westReceipt.revision);
        return true;
      }
      await response?.body?.cancel();
      return false;
    }, 15);
    pathRecoveryMs = Math.round(performance.now() - outageStarted);
    assert.ok([1006, 1011, 1012, 1013].includes((await westFeed.closed)[0]));

    const westWrite = await request(west, westItem, update);
    assert.equal(westWrite.status, 200);
    assert.equal(westWrite.headers.get("x-metis-gateway-region"), "east");
    survivingWrite = await westWrite.json();
    const westResumed = await connect(edge, west.id, west.token, "/events", westReceipt.cursor);
    assert.deepEqual((await westResumed.frame("changes")).changes, [survivingWrite]);
    westResumed.socket.close();
    const eastWrite = await request(east, eastItem, update);
    assert.equal(eastWrite.status, 200);
    assert.equal(eastWrite.headers.get("x-metis-gateway-region"), "west");
    assert.deepEqual((await eastFeed.frame("changes")).changes, [await eastWrite.json()]);
    eastFeed.socket.close();
  } finally {
    await proxyCommand("router", servers.map(server => `set server ${server} state ready`).join("; "));
  }
  await eventually("waiting for west shard traffic to return to the first gateway", async () => {
    const response = await request(west, westItem).catch(() => null);
    if (response?.status === 200 && response.headers.get("x-metis-gateway-region") === "west") {
      const restored = await response.json();
      assert.equal(restored.revision, survivingWrite.revision);
      assert.equal(restored.data.title, update.body.fields.title);
      return true;
    }
    await response?.body?.cancel();
    return false;
  }, 15);
  assert.equal(await primary("west"), originalWriter);
  assert.equal(await compose(["ps", "-q", "api"]), originalGateway);
  console.log(JSON.stringify({shardPathRecoveryMs: pathRecoveryMs, unaffectedShardFeedPreserved: true,
    shardWriterPreserved: true, gatewayProcessPreserved: true}));
}

async function verifyRegionLoss({http, edge, eastEdge, west, east, fixtureEnv, imageId, buildRevision}) {
  await compose(["up", "-d", "--wait", "api-secondary"]);
  const secondary = "http://" + await compose(["port", "api-secondary", "8091"]);
  await eventually("waiting for the edge to route to the primary", async () => {
    const response = await fetch(edge + "/ready", {signal: AbortSignal.timeout(2000)}).catch(() => null);
    await response?.body?.cancel();
    return response?.ok && response.headers.get("x-metis-gateway-region") === "west";
  });
  await verifyGatewayShardPath({http, edge, eastEdge, west, east});
  const survivingGateway = await compose(["ps", "-q", "api-secondary"]);
  await assertAppImage(survivingGateway, imageId);
  const [directoryWriter, shardWriter] = await Promise.all([primary("directory"), primary("west")]);
  assert.ok(directoryWriter && shardWriter, "Both PostgreSQL writers must be active before the regional outage");
  const databaseMembers = (scope, writer) => ["a", "b", "c"].map(suffix => {
    const id = scope + "-" + suffix;
    return {id, region: id === writer ? "west" : "east", url: "http://" + id + ":8008"};
  });
  const {shards} = JSON.parse(await readFile(new URL("./topology.json", import.meta.url), "utf8"));
  const {replicas, writeQuorum, ...primaryStore} = shards.find(shard => shard.id === "west").objectStorage;
  const storageConfigs = [primaryStore, ...replicas];
  const inventory = {
    directory: databaseMembers("directory", directoryWriter),
    shard: databaseMembers("west", shardWriter),
    witnesses: ["witness-a", "witness-b", "witness-c"].map((id, index) =>
      ({id, region: index === 0 ? "west" : "east", url: "http://" + id + ":2379/readyz"})),
    objectStores: ["objects", "objects-secondary", "objects-tertiary"].map((id, index) =>
      ({id, region: index === 0 ? "west" : "east", url: "http://" + id + ":9000/health/live",
        storage: {...storageConfigs[index], accessKeyEnv: "AWS_ACCESS_KEY_ID", secretKeyEnv: "AWS_SECRET_ACCESS_KEY"}})),
    attachmentWriteQuorum: writeQuorum
  };
  const dependencies = regionalDependencyProbe(inventory, async urls => JSON.parse(await compose(["exec", "-T", "regional-link", "node", "--input-type=module", "-e", `
    import {dependencyStatuses} from "/etc/metis/dependencies.mjs";
    console.log(JSON.stringify(await dependencyStatuses(process.argv.slice(1))));
  `, ...urls])));
  const research = await regionalResearch({edge, secondary, buildRevision});
  const endpoints = await Promise.all(storageConfigs.map(async ({endpointEnv}, index) =>
    [endpointEnv, "http://" + await compose(["port", "regional-link", String(9000 + index)])]));
  const attachmentReplicas = regionalAttachmentProbe(inventory, {...Object.fromEntries(endpoints),
    AWS_ACCESS_KEY_ID: "METISHAOBJECTS", AWS_SECRET_ACCESS_KEY: fixtureEnv.METIS_HA_OBJECT_PASSWORD});
  async function setPrimaryRouting(state) {
    await proxyCommand("edge", "set server gateways/west state " + state);
  }
  const verifyBrowser = process.env.METIS_HA_BROWSER === "1";
  let result, returningOrigin;
  try {
    result = await regionalDrill({edge, primary: http, secondary, library: west.id, token: west.token,
      collaborators: Number(process.env.METIS_REGION_COLLABORATORS ?? 4),
      verifyMcp: true, verifyTransfers: true, verifyAttachmentReuse: true, verifyBrowser,
      dependencies, attachmentReplicas, expectedBuildRevision: buildRevision,
      async failPrimary() {
        assert.ok(sample(await scrape("api"), 'metis_live_connections{transport="changes"}') >= 1,
          "The primary gateway must have an active HTTP change wait before the outage");
        await research.killPrimary();
        await compose(["kill", "-s", "SIGKILL", "api", "router", directoryWriter, shardWriter, "witness-a", "objects"]);
      },
      async restorePrimary() {
        await research.verifySurvivor();
        await setPrimaryRouting("maint");
        await compose(["start", "witness-a", directoryWriter, shardWriter, "router"]);
        await restoreObjectStore("objects", "METIS_OBJECT_ENDPOINT");
        await compose(["start", "api"]);
        returningOrigin = "http://" + await compose(["port", "api", "8091"]);
        return returningOrigin;
      },
      async routePrimary() {
        await research.verifyReturning(returningOrigin);
        await setPrimaryRouting("ready");
      }});
  } finally {
    attachmentReplicas.close();
    research.stopMonitoring();
  }
  if (verifyBrowser) {
    assert.ok(result.browserReader.attempts >= 2, "The browser did not retry the interrupted PDF page range");
    assert.equal(result.browserReader.region, result.survivingRegion);
    assert.equal(result.browserReader.failback.region, result.primaryRegion);
  }
  assert.equal(await compose(["ps", "-q", "api-secondary"]), survivingGateway);
  assert.equal(result.failback.crossGatewayUpdatesVerified, true);
  assert.ok(result.receiptRecoveryMs >= result.recoveryMs);
  assert.equal(result.httpChanges.replayedReceipts, 1);
  assert.ok(result.httpChanges.recoveryMs >= result.recoveryMs);
  assert.ok(result.httpChanges.failbackNotificationMs >= 0);
  assert.equal(result.httpNotes.replayedRevision, result.preOutageCollaboration.preservedRevision + 1);
  assert.ok(result.httpNotes.recoveryMs >= result.recoveryMs);
  assert.equal(result.httpNotes.failbackDeliveries, 2);
  assert.ok(result.httpNotes.failbackNotificationMs >= 0);
  assert.equal(result.failback.receiptLookupsVerified, 4);
  assert.equal(result.referenceTransfer.recapturedDuringOutage, true);
  assert.equal(result.referenceTransfer.verifiedAfterFailback, true);
  const transferredPdf = result.referenceTransfer.attachment.digest;
  const {outage, restored} = result.attachmentReplicas;
  assert.equal(outage.files.length, 2);
  assert.ok(outage.files.some(file => file.digest === transferredPdf &&
    file.copies.filter(copy => copy.state === "verified").length >= outage.required));
  assert.equal(restored.files.length, 3);
  assert.ok(restored.files.some(file => file.digest === transferredPdf));
  assert.ok(restored.files.every(file => file.copies.length === inventory.objectStores.length &&
    file.copies.every(copy => copy.state === "verified")));
  assert.equal(result.attachmentReuse.baseline[1].reused, false);
  assert.deepEqual(result.attachmentReuse.outage.map(file => file.digest), restored.files.map(file => file.digest));
  assert.deepEqual(result.attachmentReuse.returning, result.attachmentReuse.failback);
  assert.equal(result.mcp.replayedReceipts, 1);
  assert.ok(result.mcp.recoveryMs >= result.recoveryMs);
  assert.ok(result.mcp.failbackNotificationMs >= 0);
  const baseline = result.preOutageCollaboration;
  assert.deepEqual(baseline.regions.map(({region}) => region), [result.primaryRegion, result.survivingRegion]);
  assert.ok(baseline.regions.every(({editors, readSamples, httpEdits, websocketEdits}) =>
    editors > 0 && readSamples === editors * 6 && httpEdits === editors * 3 && websocketEdits === editors * 3));
  assert.equal(baseline.preservedRevision, baseline.collaborativeEdits + 1);
  assert.equal(result.failback.noteRevision, baseline.preservedRevision + result.collaborativeEdits + 2);
  const simulatedOneWayLinkMs = Number(composeEnv.METIS_HA_LINK_DELAY_MS);
  assert.ok(result.readP95Ms >= simulatedOneWayLinkMs * 2 - 5, "The surviving gateway bypassed the delayed link");
  const survivingMetrics = await scrape("api-secondary");
  const {reference, attachment} = result.readContinuity;
  assert.ok(reference.unavailable > 0 && attachment.unavailable > 0, "The continuous reads missed the simulated outage");
  assert.ok(reference.failback.returnedGatewayReads > 0 && attachment.failback.returnedGatewayReads > 0,
    "The continuous reads did not verify the return to the original gateway");
  assert.ok(sample(survivingMetrics, 'metis_http_requests_total{route="references",outcome="2xx"}') >=
    result.readSamples + result.concurrentReadSamples + reference.survivingGatewayReads);
  assert.ok(sample(survivingMetrics, 'metis_http_requests_total{route="attachments",outcome="2xx"}') >= attachment.survivingGatewayReads);
  const researchRecovery = await research.verifyFailback();
  const unavailableObjectStores = result.dependencies.outage.objectStores.filter(store => store.health !== 200).length;
  console.log(JSON.stringify({...result, edgeProtocol, researchRecovery, simulatedOneWayLinkMs, promotedWriters: 2,
    unavailableObjectStores, metricsVerified: true}));
  return secondary;
}

async function verifyObjectStoreLoss(gateway, {id, token}) {
  const blob = Buffer.from("Verified on independent object stores before loss");
  const during = Buffer.from("Acknowledged with two object stores still online");
  const later = Buffer.from("Uploaded after object store recovery");
  const pdf = await readFile(new URL("../../../test/tests/data/wonderland_short.pdf", import.meta.url));
  const digest = createHash("sha256").update(pdf).digest("hex");
  const resource = `${gateway}/v1/libraries/${id}/items/${randomUUID()}`;
  const auth = {authorization: "Bearer " + token};
  const base = `${gateway}/v1/libraries/${id}`;
  const importId = randomUUID(), importKey = randomUUID();
  const importBytes = Buffer.concat([pdf, Buffer.from("\n% " + importId + "\n")]);
  const importDigest = createHash("sha256").update(importBytes).digest("hex");
  const filename = "PDF import through quorum recovery.pdf";
  const importResource = `${base}/pdf-imports/${importId}/${importDigest}`;
  const importRecord = `${base}/items/${importId}`, importReceipt = `${base}/receipts/${importKey}`;
  const importPdf = () => fetch(importResource, {method: "PUT", signal: AbortSignal.timeout(8000), body: importBytes,
    headers: {...auth, "content-type": "application/pdf", "idempotency-key": importKey, "x-metis-filename": encodeURIComponent(filename)}});
  async function assertImportAbsent() {
    for (const path of [importRecord, importReceipt]) {
      const response = await fetch(path, {headers: auth, signal: AbortSignal.timeout(8000)});
      await response.body?.cancel();
      assert.equal(response.status, 404);
    }
  }
  const created = await fetch(resource, {method: "PUT", signal: AbortSignal.timeout(8000),
    headers: {...auth, "content-type": "application/json", "idempotency-key": randomUUID()},
    body: JSON.stringify({baseRevision: 0, data: {type: "book", title: "PDF attachment quorum"}})});
  assert.equal(created.status, 200);
  await created.body?.cancel();
  const pdfKey = randomUUID();
  const attach = () => fetch(resource + "/pdf/" + digest, {method: "PUT", signal: AbortSignal.timeout(8000), body: pdf,
    headers: {...auth, "content-type": "application/pdf", "idempotency-key": pdfKey}});
  const getRecord = async () => {
    const response = await fetch(resource, {headers: auth, signal: AbortSignal.timeout(8000)});
    assert.equal(response.status, 200);
    return response.json();
  };
  function request(bytes, method) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    return fetch(`${gateway}/v1/libraries/${id}/blobs/${digest}`, {method, signal: AbortSignal.timeout(8000),
      ...(method === "PUT" && {body: bytes}), headers: {authorization: "Bearer " + token}});
  }
  async function verifyRead(bytes) {
    const response = await request(bytes, "GET");
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const reservedBytes = 'metis_attachment_upload_staging_reserved_bytes';
  const libraryBudget = 512 * 1024 ** 2;
  const held = streamRequest(`${gateway}/v1/libraries/${id}/blobs/${randomBytes(32).toString("hex")}`, {method: "PUT",
    headers: {...auth, "content-length": libraryBudget}});
  held.on("error", () => {});
  try {
    held.write(Buffer.of(1));
    await eventually("waiting for the upload staging reservation", async () =>
      sample(await scrape("api-secondary"), reservedBytes) === libraryBudget, 10);
    const busy = await attach();
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get("retry-after"), "1");
    assert.equal((await busy.json()).details.capacity, "library");
    assert.equal((await getRecord()).data.attachments, undefined);
    const importBusy = await importPdf();
    assert.equal(importBusy.status, 429);
    assert.equal(importBusy.headers.get("retry-after"), "1");
    assert.equal((await importBusy.json()).details.capacity, "library");
    await assertImportAbsent();
  } finally { held.destroy(); }
  await eventually("waiting for the aborted upload reservation to clear", async () =>
    sample(await scrape("api-secondary"), reservedBytes) === 0, 10);
  assert.equal((await request(blob, "PUT")).status, 200);
  await compose(["kill", "-s", "SIGKILL", "objects"]);
  const started = performance.now();
  await verifyRead(blob);
  const survivingReadMs = Math.round(performance.now() - started);
  const writeStarted = performance.now();
  assert.equal((await request(during, "PUT")).status, 200);
  const quorumWriteMs = Math.round(performance.now() - writeStarted);
  await compose(["kill", "-s", "SIGKILL", "objects-secondary"]);
  await verifyRead(during);
  assert.equal((await request(later, "PUT")).status, 503);
  const rejected = await attach();
  assert.equal(rejected.status, 503);
  await rejected.body?.cancel();
  assert.equal((await getRecord()).data.attachments, undefined);
  const failedImport = await importPdf();
  await failedImport.body?.cancel();
  assert.equal(failedImport.status, 503);
  await assertImportAbsent();
  await restoreObjectStore("objects", "METIS_OBJECT_ENDPOINT");
  await eventually("waiting for the object store write quorum to recover", async () => {
    const response = await request(later, "PUT");
    await response.body?.cancel();
    assert.ok([200, 503].includes(response.status));
    return response.ok;
  });
  await verifyRead(later);
  const published = await attach();
  assert.equal(published.status, 201);
  assert.deepEqual(await (await attach()).json(), await published.json());
  assert.deepEqual((await getRecord()).data.attachments.map(file => file.sha256), [digest]);
  await verifyRead(pdf);
  const imported = await importPdf();
  assert.equal(imported.status, 201);
  const receipt = await imported.json();
  assert.deepEqual(receipt, {id: importId, revision: 1, sha256: importDigest, attached: true, cursor: receipt.cursor});
  assert.match(receipt.cursor, /^[1-9]\d*$/);
  const repeated = await importPdf();
  assert.equal(repeated.status, 201);
  assert.deepEqual(await repeated.json(), receipt);
  const lookedUp = await fetch(importReceipt, {headers: auth, signal: AbortSignal.timeout(8000)});
  assert.equal(lookedUp.status, 200);
  assert.deepEqual(await lookedUp.json(), receipt);
  const reference = await fetch(importRecord, {headers: auth, signal: AbortSignal.timeout(8000)});
  assert.equal(reference.status, 200);
  const {data, revision} = await reference.json();
  assert.equal(revision, 1);
  assert.deepEqual(data, {id: importId, type: "document", title: "PDF import through quorum recovery",
    attachments: [{sha256: importDigest, name: filename, size: importBytes.length, contentType: "application/pdf"}]});
  await verifyRead(importBytes);
  await restoreObjectStore("objects-secondary", "METIS_OBJECT_SECONDARY_ENDPOINT");
  const repairStarted = performance.now();
  const worker = await compose(["run", "-d", "--rm", "--no-deps", "api-secondary", "node", "service/worker.mjs"]);
  assert.ok(worker);
  async function restoredCopy(endpoint, bytes) {
    const expected = createHash("sha256").update(bytes).digest("hex");
    return (await compose(["exec", "-T", "api-secondary", "node", "--input-type=module", "-e", `
      import {createHash} from "node:crypto";
      import {GetObjectCommand, S3Client} from "@aws-sdk/client-s3";
      import {readFile} from "node:fs/promises";
      const [endpoint, scope, digest] = process.argv.slice(1);
      const {shards} = JSON.parse(await readFile(process.env.METIS_TOPOLOGY_FILE, "utf8"));
      const {bucket, prefix, region} = shards.find(shard => shard.id === "west").objectStorage;
      const s3 = new S3Client({region, endpoint: process.env[endpoint], forcePathStyle: true, maxAttempts: 1});
      try {
        const {Body} = await s3.send(new GetObjectCommand({Bucket: bucket, Key: prefix + "/libraries/" + scope + "/" + digest}),
          {abortSignal: AbortSignal.timeout(3500)});
        console.log(createHash("sha256").update(await Body.transformToByteArray()).digest("hex"));
      } catch {} finally { s3.destroy(); }
    `, endpoint, id, expected])) === expected;
  }
  // The worker drains earlier publications as well as these copies. The
  // repair budget covers its queue and retry backoff on the delayed link.
  await eventually("waiting for the recovered object stores to regain the quorum uploads", async () =>
    (await Promise.all([
      restoredCopy("METIS_OBJECT_ENDPOINT", during),
      restoredCopy("METIS_OBJECT_SECONDARY_ENDPOINT", pdf),
      restoredCopy("METIS_OBJECT_SECONDARY_ENDPOINT", importBytes),
      restoredCopy("METIS_OBJECT_SECONDARY_ENDPOINT", later)
    ])).every(Boolean), 60);
  const replicaRepairMs = Math.round(performance.now() - repairStarted);
  const uploads = await scrape("api-secondary");
  assert.equal(sample(uploads, reservedBytes), 0);
  assert.equal(sample(uploads, 'metis_attachment_upload_rejections_total{scope="library"}'), 2);
  console.log(JSON.stringify({survivingObjectReadMs: survivingReadMs, quorumWriteMs, replicaRepairMs, fileWritesResumed: true,
    pdfAttachmentRetried: true, pdfImportRetried: true, pdfImportReceiptPreserved: true, stagingCapacityVerified: true, recoveredReplicasVerified: 4}));
}

async function verifyShardMove(secondary, {edge, buildRevision}) {
  const primary = "http://" + await compose(["port", "api", "8091"]);
  const scope = randomUUID(), token = randomBytes(32).toString("hex"), item = randomUUID();
  await provision("east", scope, token);
  const itemPath = "/items/" + item, notePath = "/notes/" + item;
  const move = async command => JSON.parse(await compose(["exec", "-T", "api", "node", "service/hosted.mjs", command, scope, "west"]));
  async function request(origin, path, {method = "GET", key = randomUUID(), body, status = 200,
    credential = token, signal = AbortSignal.timeout(8000)} = {}) {
    const pdf = Buffer.isBuffer(body);
    const response = await fetch(origin + "/v1/libraries/" + scope + path, {method, signal,
      headers: {authorization: "Bearer " + credential, "content-type": pdf ? "application/pdf" : "application/json", "idempotency-key": key},
      body: pdf ? body : JSON.stringify(body)});
    if (response.status !== status) assert.fail(`${method} ${path} returned HTTP ${response.status}. ${await response.text()}`);
    if (buildRevision) assert.equal(response.headers.get(buildRevisionHeader), buildRevision);
    return response;
  }

  const agents = [];
  const stopWaits = new AbortController();
  const pendingWaits = [];
  function waitForChanges(origin, path, checkpoint, credential, status = 200) {
    const signal = AbortSignal.any([stopWaits.signal, AbortSignal.timeout(maxChangeWaitSeconds * 1000 + 8000)]);
    const query = new URLSearchParams({...checkpoint, wait: String(maxChangeWaitSeconds)});
    const pending = request(origin, path + "?" + query, {status, credential, signal});
    pending.catch(() => {});
    pendingWaits.push(pending);
    return pending;
  }
  async function confirmWait(service, transport = "changes") {
    await eventually(`waiting for an HTTP ${transport} request on ${service}`, async () =>
      sample(await scrape(service), `metis_live_connections{transport="${transport}"}`) === 1, 10);
  }
  async function subscribeAgent(credential) {
    const agent = await openAgentProbe({edge, library: scope, credential, region: "west", deadline: performance.now() + 60_000,
      verifyBuild: seen => { if (buildRevision) assert.equal(seen, buildRevision); }});
    agents.push(agent);
    return agent;
  }

  try {
    await (await request(primary, itemPath, {method: "PUT", body: {baseRevision: 0, data: {
      type: "report", title: "Reference on the source shard"
    }}})).body.cancel();
    assert.deepEqual(await move("prepare-move"), {id: scope, shard: "west", region: "west", state: "copying"});

    const pdf = await readFile(new URL("../../../test/tests/data/test.pdf", import.meta.url));
    const digest = createHash("sha256").update(pdf).digest("hex");
    const uploaded = await (await request(secondary, itemPath + "/pdf/" + digest, {method: "PUT", body: pdf, status: 201})).json();
    const indexed = await eventually("waiting for the source shard to index the PDF", async () => {
      const {changes} = await (await request(primary, "/changes?after=" + uploaded.cursor)).json();
      return changes.find(change => change.kind === "pdf-index" &&
        change.attachments.some(attachment => attachment.itemId === item && attachment.sha256 === digest));
    }, 30);
    const sourceEvents = await connect(primary, scope, token, "/events", indexed.cursor);
    assert.equal((await sourceEvents.frame("ready")).cursor, indexed.cursor);
    const sourceNote = await connect(secondary, scope, token, notePath);
    assert.equal((await sourceNote.frame("snapshot")).revision, 0);
    const note = new Y.Doc(), text = note.getText("body");
    const sendNote = (connection, update) => connection.socket.send(JSON.stringify({type: "update", update: Buffer.from(update).toString("base64")}));
    text.insert(0, "Saved while the library was staged.\n".repeat(128));
    sendNote(sourceNote, Y.encodeStateAsUpdate(note));
    assert.equal((await sourceNote.frame("ack")).revision, 1);
    const {token: reader} = await (await request(primary, "/members", {method: "POST", status: 201,
      body: {name: "Shard move reader", role: "reader", expiresAt: Date.now() + 600_000}})).json();
    const sourceAgent = await subscribeAgent(reader);
    assert.equal(sourceAgent.cursor, indexed.cursor);
    const edit = {method: "PATCH", key: randomUUID(), body: {baseRevision: uploaded.revision, fields: {title: "Edited after staging"}}};
    const sourceEditStarted = performance.now();
    const receipt = await (await request(primary, itemPath, edit)).json();
    async function verifyReceipt(events) {
      let batch;
      do { batch = await events.frame("changes"); }
      while (BigInt(batch.cursor) < BigInt(receipt.cursor));
      assert.deepEqual(batch.changes.find(change => change.cursor === receipt.cursor), receipt);
    }
    await verifyReceipt(sourceEvents);
    await sourceAgent.notificationMs(sourceEditStarted);
    const sourceWait = waitForChanges(primary, "/changes", {after: receipt.cursor}, reader, 503);
    const sourceNoteWait = waitForChanges(secondary, notePath + "/changes", {after: "1"}, reader, 503);
    await Promise.all([confirmWait("api"), confirmWait("api-secondary", "notes")]);
    assert.deepEqual(await move("move"), {id: scope, shard: "west", region: "west"});
    assert.deepEqual((await Promise.all([sourceEvents.closed, sourceNote.closed])).map(([code]) => code), [1012, 1012]);
    const paused = await sourceWait;
    assert.equal(paused.headers.get("retry-after"), "1");
    await paused.body?.cancel();
    const pausedNote = await sourceNoteWait;
    assert.equal(pausedNote.headers.get("retry-after"), "1");
    await pausedNote.body?.cancel();
    assert.ok(await Promise.race([sourceAgent.closed, delay(8000, null, {ref: false})]), "The old shard's MCP stream stayed open");
    const destinationEvents = await Promise.all([primary, secondary].map(origin => connect(origin, scope, token, "/events", indexed.cursor)));
    for (const events of destinationEvents) {
      assert.equal((await events.frame("ready")).cursor, indexed.cursor);
      await verifyReceipt(events);
    }
    const destinationNote = await connect(primary, scope, token, notePath);
    const snapshot = await destinationNote.frame("snapshot");
    assert.equal(snapshot.revision, 1);
    const peerNote = await connect(secondary, scope, token, notePath);
    assert.deepEqual(await peerNote.frame("snapshot"), snapshot);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Buffer.from(snapshot.snapshot, "base64"));
    assert.equal(peer.getText("body").toString(), text.toString());
    const vector = Buffer.from(Y.encodeStateVector(peer)).toString("base64url");
    const noteWaits = [primary, secondary].map(origin => waitForChanges(origin, notePath + "/changes",
      {after: String(snapshot.revision), vector}, reader));
    await Promise.all([confirmWait("api", "notes"), confirmWait("api-secondary", "notes")]);
    const state = Y.encodeStateVector(note);
    text.insert(text.length, " and edited on the destination");
    sendNote(destinationNote, Y.encodeStateAsUpdate(note, state));
    assert.equal((await destinationNote.frame("ack")).revision, 2);
    const propagated = await peerNote.frame("snapshot");
    assert.equal(propagated.revision, 2);
    Y.applyUpdate(peer, Buffer.from(propagated.snapshot, "base64"));
    assert.equal(peer.getText("body").toString(), text.toString());
    for (const pending of noteWaits) {
      const frame = await (await pending).json();
      assert.deepEqual([frame.type, frame.baseRevision, frame.revision], ["delta", 1, 2]);
      const resumed = new Y.Doc();
      try {
        for (const update of [snapshot.snapshot, frame.update]) Y.applyUpdate(resumed, Buffer.from(update, "base64"));
        assert.equal(resumed.getText("body").toString(), text.toString());
      } finally { resumed.destroy(); }
    }
    peer.destroy();
    note.destroy();

    for (const origin of [primary, secondary]) {
      assert.deepEqual(await (await request(origin, "/receipts/" + edit.key)).json(), receipt);
      assert.deepEqual(await (await request(origin, itemPath, edit)).json(), receipt);
      assert.equal((await (await request(origin, itemPath)).json()).data.title, edit.body.fields.title);
      const attachment = await request(origin, "/blobs/" + digest);
      assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), pdf);
      assert.deepEqual(await (await waitForChanges(origin, "/changes", {after: indexed.cursor}, reader)).json(), {changes: [receipt]});
    }

    const destinationAgent = await subscribeAgent(reader);
    assert.equal(destinationAgent.cursor, receipt.cursor);
    assert.deepEqual(await destinationAgent.replay(sourceAgent.cursor), [receipt]);
    const destinationWaits = [primary, secondary].map(origin => waitForChanges(origin, "/changes", {after: receipt.cursor}, reader));
    await Promise.all([confirmWait("api"), confirmWait("api-secondary")]);
    const destinationEditStarted = performance.now();
    const liveReceipt = await (await request(secondary, itemPath, {method: "PATCH", body: {baseRevision: receipt.revision,
      fields: {title: "Edited on the destination shard"}}})).json();
    assert.deepEqual(liveReceipt, {id: item, revision: receipt.revision + 1, cursor: String(BigInt(receipt.cursor) + 1n)});
    const pages = await Promise.all(destinationWaits.map(async pending => (await pending).json()));
    assert.deepEqual(pages, [{changes: [liveReceipt]}, {changes: [liveReceipt]}]);
    await destinationAgent.notificationMs(destinationEditStarted);
    assert.deepEqual(await destinationAgent.replay(receipt.cursor), [liveReceipt]);
    for (const {socket} of [...destinationEvents, destinationNote, peerNote]) socket.close();
    console.log(JSON.stringify({shardMove: "east to west", changeCursorResumed: true, writeReceiptPreserved: true, receiptLookupsVerified: 2,
      noteConvergedAcrossGateways: true, attachmentBytesVerified: true,
      httpChanges: {sourceWaitStatus: paused.status, gatewaysReplayed: pages.length, gatewaysReceivingLiveReceipt: pages.length},
      httpNotes: {sourceWaitStatus: pausedNote.status, gatewaysDeliveringDelta: noteWaits.length},
      mcp: {streamResumed: true, replayedReceipts: 1, liveReceiptDelivered: true}}));
  } finally {
    stopWaits.abort();
    await Promise.allSettled([...pendingWaits, ...agents.map(agent => agent.close())]);
  }
}

try {
  const fixture = await init();
  await verifyRegionalDeployment(fixture);
  await verify(fixture);
  const secondary = await verifyRegionLoss(fixture);
  await verifyObjectStoreLoss(secondary, fixture.west);
  await verifyShardMove(secondary, fixture);
  console.log(JSON.stringify({serverImageId: fixture.imageId}));
} catch (error) {
  console.error("HA smoke failed", error.stack);
  if (error.readContinuity || error.preOutageCollaboration || error.httpChanges || error.httpNotes || error.mcp || error.referenceTransfer ||
      error.dependencies || error.attachmentReplicas || error.attachmentReuse || error.browserReader) {
    console.error(JSON.stringify({readContinuity: error.readContinuity, preOutageCollaboration: error.preOutageCollaboration,
      httpChanges: error.httpChanges, httpNotes: error.httpNotes, mcp: error.mcp, referenceTransfer: error.referenceTransfer,
      dependencies: error.dependencies,
      attachmentReplicas: error.attachmentReplicas, attachmentReuse: error.attachmentReuse, browserReader: error.browserReader}));
  }
  if (error.stderr) console.error(error.stderr);
  const logs = await compose(["logs", "--no-color", "--tail", "100", "api", "api-secondary"]).catch(() => "");
  for (const line of logs.split("\n")) {
    if (line.includes('{"event":"metis_http_error",')) console.error(line);
  }
  console.error(await compose(["ps", "-a"]).catch(() => ""));
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  await compose(["down", "--volumes", "--remove-orphans"]).catch(error => {
    console.error("Fixture cleanup failed for " + project, error.message);
    process.exitCode = 1;
  });
  await rm(root, {recursive: true, force: true});
}
