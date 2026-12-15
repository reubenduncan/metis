import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {createConnection, createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {database} from "../service/database.mjs";
import {openHosted} from "../service/hosted.mjs";
import {liveAdmission, liveAdmissionSettings} from "../service/live-admission.mjs";
import {gatewayMetrics, metricsServer} from "../service/metrics.mjs";
import {apiServer} from "../service/server.mjs";
import {hostedLiveCapacity} from "./hosted-live.mjs";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

async function serve(topology, region) {
  const hosted = await openHosted(topology);
  const live = liveAdmission(liveAdmissionSettings(process.env, true));
  const metrics = gatewayMetrics();
  const key = randomBytes(32);
  const monitor = metricsServer(metrics, {key}, hosted.poolStats, null, live);
  const gateway = apiServer(hosted.resolveLibrary, {metrics, live, region, ready: hosted.ready, readyShard: hosted.readyShard});
  process.once("SIGTERM", async () => {
    await Promise.all([gateway.shutdown(), new Promise(resolve => monitor.close(resolve))]);
    await hosted.close();
    process.disconnect?.();
  });
  process.send({origin: await listen(gateway), metricsOrigin: await listen(monitor), metricsToken: key.toString("hex")});
}

async function fixture() {
  const connection = process.env.DATABASE_URL;
  assert.ok(connection, "Set DATABASE_URL to an account that can create and drop temporary benchmark databases");
  const count = Number(process.env.METIS_BENCH_LIBRARIES ?? 64);
  assert.ok(Number.isSafeInteger(count) && count >= 2, "Configure at least two benchmark libraries");
  const manageCredentials = process.env.METIS_BENCH_MANAGED_CREDENTIALS === "1";
  const readers = Number(process.env.METIS_BENCH_READERS_PER_LIBRARY ?? 32);
  if (!manageCredentials) assert.ok(Number.isSafeInteger(readers) && readers > 0, "Configure at least one reader per benchmark library");
  const live = liveAdmissionSettings(process.env, true);
  const url = new URL(connection);
  const engine = url.protocol === "mysql:" ? "MySQL" : "PostgreSQL";
  const root = await mkdtemp(join(tmpdir(), "metis-hosted-live-"));
  const db = database(connection);
  const created = [];
  const children = [];
  const edgeClients = new Set();
  let hosted, edge;
  async function temporaryDatabase() {
    const name = "metis_live_" + randomBytes(8).toString("hex");
    await db.raw("create database ??", [name]);
    created.push(name);
    const target = new URL(url);
    target.pathname = "/" + name;
    return target.href;
  }
  async function startGateway(topology, env, region) {
    const child = fork(fileURLToPath(import.meta.url), ["--gateway", topology, region], {env, stdio: ["ignore", "inherit", "inherit", "ipc"]});
    const finished = once(child, "exit");
    const runner = {child, finished};
    children.push(runner);
    const startup = once(child, "message", {signal: AbortSignal.timeout(15000)});
    return Promise.race([startup.then(([settings]) => {
      runner.origin = settings.origin;
      return settings;
    }), finished.then(([code]) => { throw new Error("Benchmark gateway exited with " + code); })]);
  }
  try {
    const env = {...process.env, METIS_BENCH_DIRECTORY: await temporaryDatabase(), METIS_BENCH_WEST: await temporaryDatabase(),
      METIS_BENCH_EAST: await temporaryDatabase()};
    const topology = join(root, "topology.json");
    const shards = ["west", "east"];
    await writeFile(topology, JSON.stringify({directoryEnv: "METIS_BENCH_DIRECTORY", shards: shards.map(id => ({id, region: id,
      databaseEnv: "METIS_BENCH_" + id.toUpperCase(), blobRoot: join(root, id)}))}));
    hosted = await openHosted(topology, env);
    await hosted.migrate();
    const libraries = [];
    for (let index = 0; index < count; index++) {
      const id = randomUUID(), shard = shards[index % shards.length];
      const ownerToken = randomBytes(32).toString("hex");
      await hosted.provision(id, shard, ownerToken);
      if (manageCredentials) {
        libraries.push({id, shard, ownerToken});
        continue;
      }
      const {library} = await hosted.resolveLibrary(id);
      const {token: editorToken} = await library.members.issue({name: "Benchmark editor", role: "editor"});
      const readerTokens = [];
      const expectedReaders = index === 0 ? Math.max(readers, Math.ceil(live.library / 2)) : readers;
      for (let reader = 0; reader < expectedReaders; reader++) {
        const {token} = await library.members.issue({name: "Benchmark reader " + (reader + 1), role: "reader"});
        readerTokens.push(token);
      }
      libraries.push({id, shard, editorToken, readerTokens});
    }
    const gateways = await Promise.all(shards.map(shard => startGateway(topology, env, shard)));
    let failGateway, failoverOrigin;
    if (process.env.METIS_BENCH_FAILOVER === "1") {
      let target = new URL(gateways[0].origin);
      edge = createServer(client => {
        edgeClients.add(client);
        const upstream = createConnection({host: target.hostname, port: Number(target.port)});
        const close = () => { client.destroy(); upstream.destroy(); };
        client.on("error", close).once("close", () => { edgeClients.delete(client); close(); });
        upstream.on("error", close).once("close", close);
        client.pipe(upstream).pipe(client);
      });
      failoverOrigin = await listen(edge);
      failGateway = async gateway => {
        const runner = children.find(child => child.origin === gateway.origin);
        assert.ok(runner?.child.kill("SIGKILL"), "Could not stop the disposable benchmark gateway");
        await runner.finished;
        target = new URL(gateways[1].origin);
      };
    }
    const result = await hostedLiveCapacity({gateways, libraries, rounds: Number(process.env.METIS_BENCH_ROUNDS ?? 36),
      roundIntervalMs: Number(process.env.METIS_BENCH_ROUND_INTERVAL_MS ?? 1_000),
      concurrentLibraries: Number(process.env.METIS_BENCH_ACTIVE_LIBRARIES ?? 8),
      connectConcurrency: Number(process.env.METIS_BENCH_CONNECT_CONCURRENCY ?? 48),
      verifyHttpWaits: process.env.METIS_BENCH_HTTP_WAITS === "1",
      failoverOrigin, failoverWaitMs: Number(process.env.METIS_BENCH_FAILOVER_WAIT_MS ?? 120_000)}, {failGateway});
    if (manageCredentials) {
      let revoked = 0;
      for (const {id} of libraries) {
        const {library} = await hosted.resolveLibrary(id);
        const members = await library.members.list();
        assert.ok(members.every(member => member.revokedAt && member.expiresAt === result.credentials.expiresAt),
          "Every temporary benchmark credential must be revoked with the expected expiry");
        revoked += members.length;
      }
      assert.equal(result.credentials.revoked, revoked);
      assert.equal(result.credentials.readersIssued, result.authenticatedReaderCredentials);
      assert.equal(result.credentials.editorsIssued, libraries.length);
    }
    console.log(JSON.stringify({engine, ...result}, null, 2));
  } finally {
    for (const client of edgeClients) client.destroy();
    if (edge?.listening) await new Promise(resolve => edge.close(resolve));
    await Promise.allSettled(children.map(async ({child, finished}) => {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try { await finished; } finally { clearTimeout(force); }
    }));
    try {
      await hosted?.close();
    } finally {
      try {
        const dropped = await Promise.allSettled(created.map(name => db.raw("drop database ??", [name])));
        const failed = dropped.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      } finally {
        await Promise.all([db.destroy(), rm(root, {recursive: true, force: true})]);
      }
    }
  }
}

if (process.argv[2] === "--gateway") await serve(process.argv[3], process.argv[4]);
else await fixture();
