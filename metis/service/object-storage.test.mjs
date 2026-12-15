import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer, request as httpRequest} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {buffer} from "node:stream/consumers";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {
  CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command,
  PutObjectCommand, S3Client
} from "@aws-sdk/client-s3";
import {openHosted} from "./hosted.mjs";
import {objectStorage, objectStorageConfig} from "./object-storage.mjs";
import {apiServer} from "./server.mjs";
import {pollWorker} from "./worker.mjs";
import {startAttachmentRepairWorker} from "./attachment-repairs.mjs";
import {database} from "./database.mjs";

const region = "us-east-1";
const endpoint = process.env.METIS_TEST_S3_ENDPOINT;
const replicaEndpoint = process.env.METIS_TEST_S3_REPLICA_ENDPOINT;
const tertiaryEndpoint = process.env.METIS_TEST_S3_TERTIARY_ENDPOINT;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const stream = bytes => Readable.from([bytes]);
const execute = promisify(execFile);

test("object storage validates endpoint and credentials without embedding them in topology", () => {
  const base = {bucket: "metis-private", region};
  assert.deepEqual(objectStorageConfig(base, {}), {...base, prefix: "", forcePathStyle: false,
    endpoint: undefined, credentials: undefined});
  assert.throws(() => objectStorageConfig({...base, prefix: "../bad"}, {}), /Invalid bucket, region, prefix/);
  assert.throws(() => objectStorageConfig({...base, accessKeyEnv: "ACCESS"}, {ACCESS: "local"}), /environment variable/);
  assert.throws(() => objectStorageConfig({...base, replicas: [base]}, {}), /distinct buckets or endpoints/);
  assert.throws(() => objectStorageConfig({...base, replicas: [{...base, replicas: []}]}, {}), /flat array/);
  const replicas = [{...base, bucket: "metis-secondary"}, {...base, bucket: "metis-tertiary"}];
  assert.equal(objectStorageConfig({...base, replicas, writeQuorum: 2}, {}).writeQuorum, 2);
  assert.equal(objectStorageConfig({...base, writeQuorum: 1}, {}).writeQuorum, 1);
  for (const writeQuorum of [null, "2", 0, 1, 2.5, 4]) {
    assert.throws(() => objectStorageConfig({...base, replicas, writeQuorum}, {}), /strict majority/);
  }
  assert.throws(() => objectStorageConfig({...base, replicas: replicas.slice(0, 1), writeQuorum: 1}, {}), /strict majority/);
  assert.throws(() => objectStorageConfig({...base, replicas: [{...replicas[0], writeQuorum: 1}]}, {}), /flat array/);
  for (const url of ["file:///tmp/objects", "https://secret@example.test", "https://example.test/?token=secret", "wrong"]) {
    assert.throws(() => objectStorageConfig({...base, endpointEnv: "ENDPOINT"}, {ENDPOINT: url}), /Invalid object storage endpoint/);
  }
});

async function bucketFixture(t, address = endpoint) {
  const s3 = new S3Client({region, endpoint: address, forcePathStyle: true, maxAttempts: 1});
  const bucket = "metis-" + randomUUID();
  t.after(async () => {
    try {
      const params = {Bucket: bucket};
      while (true) {
        const page = await s3.send(new ListObjectsV2Command(params));
        if (!page.Contents?.length) break;
        const removed = await s3.send(new DeleteObjectsCommand({...params, Delete: {Objects: page.Contents.map(({Key}) => ({Key}))}}));
        assert.equal(removed.Errors?.length ?? 0, 0);
      }
      await s3.send(new DeleteBucketCommand(params));
    } finally { s3.destroy(); }
  });
  await s3.send(new CreateBucketCommand({Bucket: bucket}));
  return {s3, bucket, config: {region, endpoint: address, forcePathStyle: true, bucket, prefix: "west"}};
}

test("independent object stores serve verified attachment reads and gate publication when a copy fails", {
  skip: (!endpoint || !replicaEndpoint || endpoint === replicaEndpoint) && "Requires two independent S3-compatible endpoints",
  timeout: 35000
}, async t => {
  const [primary, secondary] = await Promise.all([bucketFixture(t), bucketFixture(t, replicaEndpoint)]);
  const root = await mkdtemp(join(tmpdir(), "metis-storage-replicas-"));
  let mode = "healthy", reads;
  const relay = await faultRelay(t, endpoint, req => {
    if (req.method === "HEAD" || req.method === "GET") reads?.push([req.method, req.headers.range]);
    if ((mode === "wrong-range" || mode === "reject-range") && req.method === "GET" && req.headers.range) return mode;
    if (mode === "stall-head" && req.method === "HEAD") return "stall";
    if (mode === "offline" || (mode === "offline-get" && req.method === "GET") ||
        (mode === "reject-copy" && req.headers["x-amz-copy-source"])) return "reject";
  });
  const scope = randomUUID(), token = randomBytes(32).toString("hex");
  const topology = join(root, "topology.json");
  await writeFile(topology, JSON.stringify({directoryEnv: "MIRROR_TEST_DATABASE", shards: [
    {id: "west", region, databaseEnv: "MIRROR_TEST_DATABASE", objectStorage: {
      bucket: primary.bucket, region, endpointEnv: "MIRROR_TEST_PRIMARY", prefix: "west", replicas: [
        {bucket: secondary.bucket, region, endpointEnv: "METIS_TEST_S3_REPLICA_ENDPOINT", prefix: "west"}
      ]}}
  ]}));
  const env = {...process.env, MIRROR_TEST_DATABASE: process.env.DATABASE_URL,
    MIRROR_TEST_PRIMARY: relay, METIS_TOPOLOGY_FILE: topology};
  const hosted = await openHosted(topology, env);
  const server = apiServer(hosted.resolveLibrary, {ready: hosted.ready, provider: null, discover: null});
  t.after(async () => {
    if (server.listening) await server.shutdown();
    await hosted.close();
    await rm(root, {recursive: true, force: true});
  });
  await hosted.migrate();
  await hosted.provision(scope, "west", token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port + "/v1/libraries/" + scope;
  const request = (path, {method = "GET", body, headers, credential = token} = {}) => fetch(base + path,
    {method, body, headers: {authorization: "Bearer " + credential, ...headers}, signal: AbortSignal.timeout(8000)});
  const pdf = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const digest = hash(pdf), key = "west/libraries/" + scope + "/" + digest;
  const keys = async copy => (await copy.s3.send(new ListObjectsV2Command({Bucket: copy.bucket}))).Contents?.map(object => object.Key) ?? [];
  // Existing deployments initially have attachments only in the original store.
  await primary.s3.send(new PutObjectCommand({Bucket: primary.bucket, Key: key, Body: pdf}));
  const reuse = () => request("/blobs/" + digest + "/reuse", {method: "POST", body: JSON.stringify({size: pdf.length}),
    headers: {"content-type": "application/json"}});
  assert.deepEqual(await (await reuse()).json(), {digest, size: pdf.length, reused: false});
  const {stdout} = await execute(process.execPath, [fileURLToPath(new URL("./hosted.mjs", import.meta.url)),
    "reconcile-attachments", scope], {env, timeout: 8000});
  assert.deepEqual(JSON.parse(stdout), {checked: 1, repaired: 1});
  assert.deepEqual(await hosted.reconcileAttachments(scope), {checked: 1, repaired: 0});
  assert.deepEqual(await keys(primary), [key]);
  assert.deepEqual(await keys(secondary), [key]);
  assert.deepEqual(await (await reuse()).json(), {digest, size: pdf.length, reused: true});

  const context = await hosted.resolveLibrary(scope);
  const capture = await context.library.members.issue({name: "Mirror browser", role: "capture"});
  const captureKey = randomUUID();
  const recorded = await request("/capture", {method: "POST", credential: capture.token,
    body: JSON.stringify({type: "article-journal", title: "Replicated PDF", DOI: "10.5555/replicated"}),
    headers: {"content-type": "application/json", "idempotency-key": captureKey}});
  const {id} = await recorded.json();
  const fresh = Buffer.concat([pdf, Buffer.from("\n% New archival copy\n")]);
  const freshDigest = hash(fresh), next = "west/libraries/" + scope + "/" + freshDigest;
  const upload = {method: "PUT", credential: capture.token, body: fresh,
    headers: {"idempotency-key": randomUUID(), "content-type": "application/pdf"}};
  const capturePath = "/capture/" + captureKey + "/pdf/" + freshDigest;
  mode = "reject-copy";
  assert.equal((await request(capturePath, upload)).status, 503);
  assert.equal((await (await request("/items/" + id)).json()).data.attachments, undefined);
  assert.deepEqual(await keys(primary), [key]);
  assert.deepEqual((await keys(secondary)).sort(), [key, next].sort());
  mode = "healthy";
  const retried = await request(capturePath, upload);
  assert.equal(retried.status, 201);
  assert.equal((await retried.json()).sha256, freshDigest);
  for (const copy of [primary, secondary]) assert.deepEqual((await keys(copy)).sort(), [key, next].sort());

  const blob = "/blobs/" + freshDigest;
  for (const [requested, first, last] of [
    ["bytes=4-19", 4, 19],
    ["bytes=0004-", 4, fresh.length - 1],
    ["bytes=-16", fresh.length - 16, fresh.length - 1],
    ["bytes=4-9999999999", 4, fresh.length - 1]
  ]) {
    reads = [];
    const response = await request(blob, {headers: {range: requested, "if-range": '"' + freshDigest + '"'}});
    assert.equal(response.status, 206, requested);
    assert.equal(response.headers.get("content-range"), `bytes ${first}-${last}/${fresh.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fresh.subarray(first, last + 1));
    assert.deepEqual(reads, [["GET", requested.replace("0004", "4")]], "A range read should need just one storage request");
  }
  reads = [];
  const full = await request(blob, {headers: {range: "bytes=4-19", "if-range": '"stale"'}});
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), fresh);
  assert.deepEqual(reads, [["GET", undefined]]);
  reads = [];
  const head = await request(blob, {method: "HEAD"});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(fresh.length));
  assert.deepEqual(reads, [["HEAD", undefined]]);
  for (const range of ["bytes=0-3,4-8", "bytes=" + fresh.length + "-"]) {
    const response = await request(blob, {headers: {range}});
    assert.equal(response.status, 416, range);
    assert.equal(response.headers.get("content-range"), "bytes */" + fresh.length);
    await response.body?.cancel();
  }
  reads = undefined;
  async function tryRange(fault) {
    mode = fault;
    const response = await request(blob, {headers: {range: "bytes=4-19"}});
    assert.equal(response.status, 206, fault);
    assert.equal(response.headers.get("content-range"), `bytes 4-19/${fresh.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fresh.subarray(4, 20));
  }
  await tryRange("wrong-range");
  await tryRange("reject-range");
  const described = await context.blobs.describe(freshDigest);
  assert.equal(described.size, fresh.length);
  assert.deepEqual(await buffer(await described.stream({start: 4, end: 19})), fresh.subarray(4, 20));
  for (const fault of ["offline-get", "stall-head", "offline"]) await tryRange(fault);
  assert.equal((await request("/blobs/" + "a".repeat(64))).status, 503);
  const archive = join(root, "archive");
  await hosted.backup(scope, archive);
  assert.deepEqual(await readFile(join(archive, "blobs", scope, freshDigest)), fresh);
  mode = "healthy";
  assert.equal((await request("/blobs/" + "a".repeat(64))).status, 404);
});

function faultRelay(t, endpoint, fault) {
  const relay = createServer(async (req, res) => {
    const behavior = await fault(req);
    if (res.destroyed) return;
    if (behavior === "reject-range") {
      req.resume();
      res.writeHead(416).end();
      return;
    }
    if (behavior === "stall" || behavior === "reject") {
      req.resume();
      if (behavior === "reject") res.writeHead(503).end();
      return;
    }
    const upstream = httpRequest(new URL(req.url, endpoint), {method: req.method, headers: req.headers}, reply => {
      const headers = behavior === "wrong-range" ? {...reply.headers, "content-range": "bytes 0-15/16"} : reply.headers;
      res.writeHead(reply.statusCode, headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  t.after(async () => {
    relay.closeAllConnections();
    await new Promise(resolve => relay.close(resolve));
  });
  relay.listen(0, "127.0.0.1");
  return once(relay, "listening").then(() => "http://127.0.0.1:" + relay.address().port);
}

test("a slow attachment replica is bypassed across libraries and probed once before it serves reads again", {
  skip: (!endpoint || !replicaEndpoint || endpoint === replicaEndpoint) && "Requires two independent S3-compatible endpoints",
  timeout: 25000
}, async t => {
  const [primary, secondary] = await Promise.all([bucketFixture(t), bucketFixture(t, replicaEndpoint)]);
  const libraries = [randomUUID(), randomUUID()];
  const shared = Buffer.from("Page shared across replicas");
  const older = Buffer.from("Page that predates replication");
  for (const [library, bytes, copies] of [
    ...libraries.map(library => [library, shared, [primary, secondary]]),
    [libraries[0], older, [primary]]
  ]) {
    const Key = "west/libraries/" + library + "/" + hash(bytes);
    await Promise.all(copies.map(copy => copy.s3.send(new PutObjectCommand({Bucket: copy.bucket, Key, Body: bytes}))));
  }

  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  let mode = "healthy", primaryGets = 0, primaryHeads = 0;
  const relay = await faultRelay(t, endpoint, req => {
    if (req.method === "HEAD") {
      primaryHeads++;
      if (mode === "stall-head") return "stall";
    }
    if (req.method !== "GET") return;
    primaryGets++;
    if (mode === "stall") return "stall";
    if (mode === "probe") {
      reached.resolve();
      return resume.promise;
    }
  });
  t.after(resume.resolve);
  const storage = objectStorage({...primary.config, endpoint: relay, replicas: [secondary.config]});
  t.after(storage.close);
  const range = {start: 2, end: 10};
  async function read(library, bytes = shared) {
    const {stream} = await storage.forLibrary(library).open(hash(bytes), {range});
    assert.deepEqual(await buffer(stream), bytes.subarray(range.start, range.end + 1));
  }
  await assert.rejects(storage.forLibrary(libraries[0]).open("0".repeat(64), {range}), {status: 404});
  const beforeHealthyRead = primaryGets;
  await read(libraries[0]);
  assert.equal(primaryGets, beforeHealthyRead + 1, "A missing attachment should leave the preferred store eligible");

  mode = "stall";
  await read(libraries[0]);
  const failedGets = primaryGets;
  assert.ok(failedGets > 0);
  await Promise.all(libraries.flatMap(library => [read(library), read(library)]));
  assert.equal(primaryGets, failedGets, "Later page reads should bypass the stalled store across libraries");
  const described = await storage.forLibrary(libraries[1]).describe(hash(shared));
  assert.equal(primaryHeads, 1, "A GET failure should leave HEAD requests eligible");
  assert.deepEqual(await buffer(await described.stream(range)), shared.subarray(range.start, range.end + 1));
  assert.equal(primaryGets, failedGets);

  mode = "probe";
  await delay(5100);
  const probe = read(libraries[0]);
  probe.catch(() => {});
  try {
    await Promise.race([reached.promise, probe.then(() => assert.fail("The preferred store was never probed"))]);
    await Promise.all(libraries.flatMap(library => [read(library), read(library)]));
    assert.equal(primaryGets, failedGets + 1, "Only one request should probe the recovering store");
  } finally { resume.resolve(); }
  await probe;
  mode = "healthy";
  await read(libraries[1]);
  assert.equal(primaryGets, failedGets + 2, "A successful probe should restore the configured preference");

  mode = "stall-head";
  assert.equal((await storage.forLibrary(libraries[0]).describe(hash(shared))).size, shared.length);
  const failedHeads = primaryHeads;
  assert.ok(failedHeads > 1);
  assert.equal((await storage.forLibrary(libraries[1]).describe(hash(shared))).size, shared.length);
  assert.equal(primaryHeads, failedHeads, "Later metadata reads should bypass the stalled HEAD");
  await read(libraries[0]);
  assert.equal(primaryGets, failedGets + 3, "A HEAD failure should leave GET requests eligible");

  mode = "stall";
  await read(libraries[0]);
  const beforeOlder = primaryGets;
  mode = "healthy";
  await read(libraries[0], older);
  assert.equal(primaryGets, beforeOlder + 1, "A replica miss should still check a store that may hold the only copy");
});

test("a write quorum tolerates stalled optional copies and repairs them after recovery", {
  skip: (![endpoint, replicaEndpoint, tertiaryEndpoint].every(Boolean) ||
    new Set([endpoint, replicaEndpoint, tertiaryEndpoint]).size !== 3) && "Requires three independent S3-compatible endpoints",
  timeout: 35000
}, async t => {
  const [primary, secondary, tertiary] = await Promise.all([
    bucketFixture(t), bucketFixture(t, replicaEndpoint), bucketFixture(t, tertiaryEndpoint)
  ]);
  let primaryFault = "stall-stage", secondaryFault = false, tertiaryFault = false;
  const [primaryRelay, secondaryRelay, tertiaryRelay] = await Promise.all([
    faultRelay(t, endpoint, req => {
      if (primaryFault === "stall-stage" && req.method === "PUT" && req.url.includes("/staging/")) return "stall";
      if (primaryFault === "stall-copy" && req.headers["x-amz-copy-source"]) return "stall";
      if (primaryFault === "reject-copy" && req.headers["x-amz-copy-source"]) return "reject";
    }),
    faultRelay(t, replicaEndpoint, req => secondaryFault && req.headers["x-amz-copy-source"] && "reject"),
    faultRelay(t, tertiaryEndpoint, req => tertiaryFault && req.headers["x-amz-copy-source"] && "reject")
  ]);
  const storage = objectStorage({...primary.config, endpoint: primaryRelay, writeQuorum: 2, replicas: [
    {...secondary.config, endpoint: secondaryRelay}, {...tertiary.config, endpoint: tertiaryRelay}
  ]});
  t.after(storage.close);
  const scope = randomUUID(), blobs = storage.forLibrary(scope);
  const key = digest => "west/libraries/" + scope + "/" + digest;
  const bytesIn = async (copy, digest) => {
    const result = await copy.s3.send(new GetObjectCommand({Bucket: copy.bucket, Key: key(digest)}));
    return Buffer.from(await result.Body.transformToByteArray());
  };
  let acknowledged = 0;
  const put = async bytes => {
    const digest = hash(bytes);
    const saved = await blobs.put(digest, stream(bytes), async publish => {
      await publish();
      acknowledged++;
    });
    assert.equal(saved.digest, digest);
    return digest;
  };
  for (const fault of ["stall-stage", "stall-copy"]) {
    primaryFault = fault;
    const bytes = Buffer.from("Attachment uploaded at quorum with " + fault);
    const started = performance.now();
    const digest = await put(bytes);
    assert.ok(performance.now() - started < 8000, "Optional copy stalled the acknowledged upload");
    await assert.rejects(bytesIn(primary, digest), {name: "NoSuchKey"});
    for (const copy of [secondary, tertiary]) assert.deepEqual(await bytesIn(copy, digest), bytes);
    const found = await blobs.open(digest);
    assert.deepEqual(Buffer.from(await found.stream.transformToByteArray()), bytes);
  }
  assert.equal(acknowledged, 2);
  primaryFault = "reject-copy";
  secondaryFault = true;
  const retryBytes = Buffer.from("A fenced upload below quorum must be retried");
  await assert.rejects(put(retryBytes), error => error.status === 503);
  assert.equal(acknowledged, 2);
  assert.deepEqual(await bytesIn(tertiary, hash(retryBytes)), retryBytes);
  primaryFault = "stall-copy";
  tertiaryFault = true;
  const started = performance.now();
  await assert.rejects(put(Buffer.from("Two rejected copies and one stalled copy")), error => error.status === 503);
  assert.ok(performance.now() - started < 8000, "Stalled copy prevented a retryable quorum error");
  assert.equal(acknowledged, 2);
  primaryFault = "reject-copy";
  tertiaryFault = false;
  secondaryFault = false;
  await assert.rejects(blobs.reconcile((_digest, publish) => publish()), error => error.status === 503);
  primaryFault = "";
  const retryDigest = await put(retryBytes);
  for (const copy of [primary, secondary, tertiary]) assert.deepEqual(await bytesIn(copy, retryDigest), retryBytes);
  assert.deepEqual(await blobs.reconcile((_digest, publish) => publish()), {checked: 3, repaired: 2});
  assert.deepEqual(await blobs.reconcile((_digest, publish) => publish()), {checked: 3, repaired: 0});
  const corrupt = Buffer.from("Wrong bytes already stored under this digest");
  const valid = Buffer.from("Expected correct bytes");
  await primary.s3.send(new PutObjectCommand({Bucket: primary.bucket, Key: key(hash(valid)), Body: corrupt}));
  await assert.rejects(blobs.replicationStatus(hash(valid)), {status: 409});
  await assert.rejects(put(valid), error => error.status === 409);
  assert.equal(acknowledged, 3);
  for (const copy of [primary, secondary, tertiary]) {
    const staged = await copy.s3.send(new ListObjectsV2Command({Bucket: copy.bucket, Prefix: "west/staging/"}));
    assert.equal(staged.Contents?.length ?? 0, 0);
  }
});

test("object storage stages checked bytes before publication and cleans staging on rejection", {
  skip: !endpoint && "Requires a test S3-compatible service"
}, async t => {
  const {s3, bucket, config} = await bucketFixture(t);
  const storage = objectStorage(config);
  t.after(storage.close);
  const scope = randomUUID(), blobs = storage.forLibrary(scope);
  const bytes = Buffer.from("An immutable attachment");
  const digest = hash(bytes);
  const list = async () => (await s3.send(new ListObjectsV2Command({Bucket: bucket}))).Contents?.map(row => row.Key) ?? [];

  await assert.rejects(blobs.put(digest, stream(Buffer.from("wrong"))), {status: 422});
  assert.deepEqual(await list(), []);
  await assert.rejects(blobs.put(digest, stream(bytes), async () => {
    assert.ok((await list())[0].startsWith("west/staging/" + scope + "/"));
    await assert.rejects(blobs.open(digest), {status: 404});
    throw new Error("Publication fenced");
  }), /Publication fenced/);
  assert.deepEqual(await list(), []);

  assert.deepEqual(await blobs.put(undefined, stream(bytes), async (publish, size, actual) => {
    assert.equal(actual, digest);
    assert.equal(size, bytes.length);
    await publish();
  }), {size: bytes.length, digest});
  assert.deepEqual(await blobs.put(digest, stream(bytes)), {size: bytes.length, digest});
  const final = "west/libraries/" + scope + "/" + digest;
  assert.deepEqual(await list(), [final]);
  const found = await blobs.open(digest);
  assert.deepEqual(Buffer.concat(await found.stream.toArray()), bytes);
  assert.deepEqual(await Array.fromAsync(blobs.list()), [digest]);
  await assert.rejects(storage.forLibrary(randomUUID()).open(digest), {status: 404});
  await s3.send(new PutObjectCommand({Bucket: bucket, Key: final, Body: "Value damaged outside the service"}));
  await assert.rejects(blobs.put(digest, stream(bytes)), {status: 409});
});

test("hosted workers fill replica gaps left by uploads, annotated transfers and live shard moves", {
  skip: (![endpoint, replicaEndpoint, tertiaryEndpoint].every(Boolean) ||
    new Set([endpoint, replicaEndpoint, tertiaryEndpoint]).size !== 3 || !process.env.RESTORE_DATABASE_URL) &&
    "Requires three independent S3 endpoints and two SQL databases",
  timeout: 50000
}, async t => {
  const [primary, secondary, tertiary] = await Promise.all([
    bucketFixture(t), bucketFixture(t, replicaEndpoint), bucketFixture(t, tertiaryEndpoint)
  ]);
  const root = await mkdtemp(join(tmpdir(), "metis-storage-repair-worker-"));
  let secondaryOffline = false, tertiaryOffline = true;
  const secondaryRelay = await faultRelay(t, replicaEndpoint, () => secondaryOffline && "reject");
  const tertiaryRelay = await faultRelay(t, tertiaryEndpoint, () => tertiaryOffline && "reject");
  const topology = join(root, "topology.json");
  const [west, east] = ["west", "east"].map(name => "repair-" + name + "-" + randomUUID().slice(0, 8));
  await writeFile(topology, JSON.stringify({directoryEnv: "REPAIR_WEST", shards: [
    {id: west, region, databaseEnv: "REPAIR_WEST", objectStorage: {bucket: primary.bucket, region, endpointEnv: "METIS_TEST_S3_ENDPOINT",
      prefix: "west", writeQuorum: 2, replicas: [
        {bucket: secondary.bucket, region, endpointEnv: "REPAIR_SECONDARY", prefix: "west"},
        {bucket: tertiary.bucket, region, endpointEnv: "REPAIR_TERTIARY", prefix: "west"}]}},
    {id: east, region, databaseEnv: "REPAIR_EAST", blobRoot: join(root, "east")}
  ]}));
  const env = {...process.env, REPAIR_WEST: process.env.DATABASE_URL, REPAIR_EAST: process.env.RESTORE_DATABASE_URL,
    REPAIR_SECONDARY: secondaryRelay, REPAIR_TERTIARY: tertiaryRelay};
  const operator = await openHosted(topology, env);
  const sql = database(env.REPAIR_WEST);
  let gateway, worker, workerRuntime, secondWorker, secondRuntime;
  try {
    await operator.migrate();
    const a = randomUUID(), b = randomUUID();
    const token = randomBytes(32).toString("hex"), other = randomBytes(32).toString("hex");
    await operator.provision(a, west, token);
    await operator.provision(b, east, other);
    gateway = apiServer(operator.resolveLibrary, {ready: operator.ready, provider: null, discover: null});
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const origin = "http://127.0.0.1:" + gateway.address().port;
    function send(scope, credential, path, body, method = "PUT", contentType = "application/octet-stream") {
      return fetch(origin + "/v1/libraries/" + scope + path, {method, body, signal: AbortSignal.timeout(8000),
        headers: {authorization: "Bearer " + credential, "content-type": contentType, "idempotency-key": randomUUID()}});
    }
    const upload = (scope, key, bytes) => send(scope, key, "/blobs/" + hash(bytes), bytes);
    const raw = Buffer.from("Quorum upload while a replica is down");
    const pdf = Buffer.from("%PDF-1.7\nFile uploaded atomically while a replica is down\n%%EOF");
    const snapshot = Buffer.from("Copied from the filesystem in the move snapshot");
    const tail = Buffer.from("Copied from the filesystem in the move journal");
    const reused = Buffer.from("An existing attachment without a recorded replica repair");
    assert.equal((await upload(a, token, raw)).status, 200);
    for (const copy of [primary, secondary]) {
      await copy.s3.send(new PutObjectCommand({Bucket: copy.bucket, Key: "west/libraries/" + a + "/" + hash(reused), Body: reused}));
    }
    const existing = await send(a, token, "/blobs/" + hash(reused) + "/reuse", JSON.stringify({size: reused.length}), "POST", "application/json");
    assert.equal(existing.status, 200);
    assert.deepEqual(await existing.json(), {digest: hash(reused), size: reused.length, reused: true});
    const item = "/items/" + randomUUID();
    assert.equal((await send(a, token, item, JSON.stringify({baseRevision: 0, data: {type: "book", title: "Quorum test", zotero: {origin: randomUUID()}}}),
      "PUT", "application/json")).status, 200);
    assert.equal((await send(a, token, item + "/pdf/" + hash(pdf), pdf, "PUT", "application/pdf")).status, 201);
    const annotationId = randomUUID();
    const comment = "Portable through a replica outage";
    const {revision, data: {attachments: [file]}} = await (await send(a, token, item, undefined, "GET")).json();
    const fields = {attachments: [{...file, annotations: [{id: annotationId, type: 2, comment, position: '{"pageIndex":0}'}]}]};
    assert.equal((await send(a, token, item, JSON.stringify({baseRevision: revision, fields}), "PATCH", "application/json")).status, 200);
    const shared = await send(a, token, item + "/annotations/zotero", undefined, "POST");
    assert.equal(shared.status, 200);
    assert.equal((await shared.json()).addedAnnotations, 1);
    assert.equal((await upload(b, other, snapshot)).status, 200);
    await operator.prepareMove(b, west);
    assert.equal((await upload(b, other, tail)).status, 200);
    await primary.s3.send(new PutObjectCommand({Bucket: primary.bucket, Key: "west/libraries/" + b + "/" + hash(tail), Body: tail}));
    secondaryOffline = true;
    await assert.rejects(operator.prepareMove(b, west), {status: 503});
    assert.equal((await operator.resolveLibrary(b)).shard, east);
    const retained = await send(b, other, "/blobs/" + hash(tail), undefined, "GET");
    assert.deepEqual(Buffer.from(await retained.arrayBuffer()), tail);
    secondaryOffline = false;
    const exported = await send(a, token, item + "/package?annotations=true", undefined, "GET");
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get("x-metis-reference-package-version"), "2");
    const zip = Buffer.from(await exported.arrayBuffer());
    const receipt = await send(b, other, "/reference-packages", zip, "POST", "application/zip");
    assert.equal(receipt.status, 201);
    const imported = await receipt.json();
    assert.deepEqual([imported.addedFiles, imported.addedAnnotations], [1, 1]);
    await operator.move(b, west);
    const notes = await send(b, other, item + "/annotations?attachment=" + hash(pdf), undefined, "GET");
    assert.equal(notes.status, 200);
    const {annotations} = await notes.json();
    assert.equal(annotations.length, 1);
    assert.deepEqual([annotations[0].id, annotations[0].attachment, annotations[0].comment],
      [annotationId, hash(pdf), comment]);
    const retry = await send(b, other, "/reference-packages", zip, "POST", "application/zip");
    assert.equal(retry.status, 200);
    const repeated = await retry.json();
    assert.deepEqual([repeated.addedFiles, repeated.addedAnnotations, repeated.existingAnnotations], [0, 0, 1]);
    const files = [[a, raw], [a, pdf], [a, reused], [b, snapshot], [b, tail], [b, pdf]];
    const repairs = () => sql("metis_attachment_repairs").whereIn("library", [a, b]);
    assert.deepEqual(new Set((await repairs().select("digest")).map(row => row.digest)), new Set(files.map(([, bytes]) => hash(bytes))));

    function read(copy, scope, bytes) {
      return copy.s3.send(new GetObjectCommand({Bucket: copy.bucket, Key: "west/libraries/" + scope + "/" + hash(bytes)}))
        .then(async result => Buffer.from(await result.Body.transformToByteArray()));
    }
    for (const [scope, bytes] of files) await assert.rejects(read(tertiary, scope, bytes), {name: "NoSuchKey"});
    await gateway.shutdown();
    secondaryOffline = true;
    tertiaryOffline = false;
    workerRuntime = await openHosted(topology, env);
    secondRuntime = await openHosted(topology, env);
    worker = startAttachmentRepairWorker(workerRuntime.attachmentQueues([west]));
    secondWorker = startAttachmentRepairWorker(secondRuntime.attachmentQueues([west]));
    async function until(condition, description) {
      for (let i = 0; i < 240; i++) {
        if (await condition()) return;
        await delay(50);
      }
      assert.fail(description);
    }
    await until(async () => (await Promise.all(files.map(([scope, bytes]) => read(tertiary, scope, bytes)
      .then(copy => copy.equals(bytes), () => false)))).every(Boolean), "The workers did not refill the recovered replica");
    assert.equal((await repairs()).length, files.length);
    secondaryOffline = false;
    await until(async () => !(await repairs().first("digest")), "The workers did not settle completed repairs");
    for (const [scope, bytes] of files) {
      for (const copy of [primary, secondary, tertiary]) assert.deepEqual(await read(copy, scope, bytes), bytes);
    }
  } finally {
    await Promise.all([worker?.close(), secondWorker?.close()]);
    await Promise.all([workerRuntime?.close(), secondRuntime?.close(), gateway?.listening && gateway.shutdown()]);
    await operator.close();
    await sql.destroy();
    await rm(root, {recursive: true, force: true});
  }
});

test("hosted replicas share protected object reads and carry attachments through moves and portable archives", {
  skip: (!endpoint || !process.env.RESTORE_DATABASE_URL) && "Requires S3 and two SQL databases",
  timeout: 30000
}, async t => {
  const {bucket} = await bucketFixture(t);
  const root = await mkdtemp(join(tmpdir(), "metis-object-storage-test-"));
  const topology = join(root, "topology.json");
  const env = {...process.env, OBJECT_TEST_WEST_URL: process.env.DATABASE_URL, OBJECT_TEST_EAST_URL: process.env.RESTORE_DATABASE_URL};
  await writeFile(topology, JSON.stringify({directoryEnv: "OBJECT_TEST_WEST_URL", shards: [
    {id: "west", region: "europe", databaseEnv: "OBJECT_TEST_WEST_URL", objectStorage:
      {bucket, region, endpointEnv: "METIS_TEST_S3_ENDPOINT", prefix: "test"}},
    {id: "east", region: "asia", databaseEnv: "OBJECT_TEST_EAST_URL", blobRoot: join(root, "east")}
  ]}));
  const runtimes = [];
  t.after(async () => {
    for (const {hosted, server} of runtimes) {
      if (server?.listening) await server.shutdown();
      await hosted.close();
    }
    await rm(root, {recursive: true, force: true});
  });
  const operator = await openHosted(topology, env);
  runtimes.push({hosted: operator});
  await operator.migrate();
  async function gateway() {
    const hosted = await openHosted(topology, env);
    const server = apiServer(hosted.resolveLibrary, {ready: hosted.ready, provider: null, discover: null});
    runtimes.push({hosted, server});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {url: "http://127.0.0.1:" + server.address().port, server};
  }
  const {url: primary, server: primaryServer} = await gateway();
  const {url: replica} = await gateway();
  const scope = randomUUID(), other = randomUUID(), item = randomUUID();
  const token = randomBytes(32).toString("hex"), otherToken = randomBytes(32).toString("hex");
  await operator.provision(scope, "west", token);
  await operator.provision(other, "west", otherToken);
  const bytes = await readFile(new URL("../../test/tests/data/test.pdf", import.meta.url));
  const digest = hash(bytes);
  const body = {baseRevision: 0, data: {type: "book", title: "Shared PDF", attachments: [{sha256: digest}]}};
  const request = (origin, path, {method = "GET", payload, library = scope, credential = token, headers} = {}) =>
    fetch(origin + "/v1/libraries/" + library + path, {method, body: Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
      headers: {authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": randomUUID(), ...headers}});
  const blobPath = "/blobs/" + digest;
  assert.equal((await request(primary, blobPath, {method: "PUT", payload: bytes})).status, 200);
  assert.equal((await request(primary, "/items/" + item, {method: "PUT", payload: body})).status, 200);
  assert.equal((await request(replica, blobPath, {library: other, credential: otherToken})).status, 404);
  const head = await request(replica, blobPath, {method: "HEAD"});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  const range = await request(replica, blobPath, {headers: {range: "bytes=0-15"}});
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 0-15/" + bytes.length);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 16));
  assert.equal((await request(replica, blobPath, {headers: {range: "bytes=9999999999-"}})).status, 416);
  await primaryServer.shutdown();
  assert.deepEqual(Buffer.from(await (await request(replica, blobPath)).arrayBuffer()), bytes);

  const archive = join(root, "backup");
  assert.equal((await operator.backup(scope, archive)).counts.blobs, 1);
  assert.deepEqual(await readFile(join(archive, "blobs", scope, digest)), bytes);
  assert.equal((await operator.prepareMove(scope, "east")).state, "copying");
  const {library: west} = await operator.resolveLibrary(scope);
  const capture = await west.members.issue({name: "Publisher capture", role: "capture"});
  const captureId = randomUUID();
  const metadata = await request(replica, "/capture", {method: "POST", credential: capture.token,
    headers: {"idempotency-key": captureId}, payload: {type: "article-journal", title: "Captured while moving", DOI: "10.5555/metis-storage"}});
  assert.equal(metadata.status, 201);
  const captured = await metadata.json();
  const tail = await readFile(new URL("../fixtures/mixed-scan.pdf", import.meta.url));
  const tailDigest = hash(tail);
  const tailPath = "/capture/" + captureId + "/pdf/" + tailDigest;
  const attach = {method: "PUT", credential: capture.token, payload: tail,
    headers: {"content-type": "application/pdf", "idempotency-key": randomUUID()}};
  const uploaded = await request(replica, tailPath, attach);
  assert.equal(uploaded.status, 201);
  const linked = await uploaded.json();
  assert.equal(linked.id, captured.id);
  await west.markDuplicate(captured.id, randomUUID(), {baseRevision: linked.revision, target: item, targetRevision: 1});
  await operator.move(scope, "east");
  assert.deepEqual(await readFile(join(root, "east", scope, digest)), bytes);
  assert.deepEqual(await readFile(join(root, "east", scope, tailDigest)), tail);
  assert.deepEqual(await (await request(replica, tailPath, attach)).json(), linked);
  assert.equal((await (await request(replica, "/items/" + captured.id)).json()).data.attachments[0].sha256, tailDigest);
  const latePdf = Buffer.concat([tail, Buffer.from("\n% Captured after the shard moved\n")]);
  const lateDigest = hash(latePdf);
  const latePath = "/capture/" + captureId + "/pdf/" + lateDigest;
  const late = await request(replica, latePath, {...attach, payload: latePdf,
    headers: {...attach.headers, "idempotency-key": randomUUID()}});
  assert.equal(late.status, 201);
  const stored = await late.json();
  assert.equal(stored.id, captured.id);
  assert.equal(stored.attachmentItem, item);
  const retained = await (await request(replica, "/items/" + item)).json();
  assert.equal(retained.data.title, "Shared PDF");
  assert.deepEqual(retained.data.attachments.map(file => file.sha256), [digest, lateDigest]);
  assert.deepEqual(await readFile(join(root, "east", scope, lateDigest)), latePdf);
  await assert.rejects(operator.restore(scope, archive), /Destination library contains changes/);

  // Exercise the opposite direction with a separate library and no old row
  // on the destination. The backup keeps the same portable archive format.
  const incoming = randomUUID(), incomingOwner = randomBytes(32).toString("hex");
  await operator.provision(incoming, "east", incomingOwner);
  assert.equal((await request(replica, blobPath, {library: incoming, credential: incomingOwner, method: "PUT", payload: bytes})).status, 200);
  const provider = createServer(async (req, res) => {
    const envelope = JSON.parse(Buffer.concat(await req.toArray()));
    const {passages: [first]} = JSON.parse(envelope.messages.at(-1).content);
    const content = JSON.stringify({findings: [{claim: "Zotero helps organize research.",
      evidence: [{passage: first.id, quote: first.text}]}]});
    res.end(JSON.stringify({choices: [{message: {content}}], model: "storage-fixture"}));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const resolved = new Set();
  const worker = pollWorker(async () => {
    const context = await operator.resolveLibrary(incoming);
    resolved.add(context.shard);
    return {jobs: context.library.jobs, blobs: context.blobs};
  }, {url: new URL("http://127.0.0.1:" + provider.address().port), model: "storage-fixture"});
  const until = async condition => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await delay(25);
    }
    assert.fail("Hosted worker did not reach the expected state");
  };
  t.after(async () => {
    await worker.close();
    await new Promise(resolve => provider.close(resolve));
  });
  await until(() => resolved.has("east"));
  await operator.move(incoming, "west");
  assert.deepEqual(Buffer.from(await (await request(replica, blobPath, {library: incoming,
    credential: incomingOwner})).arrayBuffer()), bytes);
  const incomingArchive = join(root, "incoming-backup");
  assert.equal((await operator.backup(incoming, incomingArchive)).counts.blobs, 1);
  assert.equal((await operator.restore(incoming, incomingArchive)).counts.blobs, 1);
  const {library} = await operator.resolveLibrary(incoming);
  await library.put(item, randomUUID(), 0, body.data);
  const jobId = randomUUID();
  await library.jobs.submit(jobId, {mode: "summarise", sources: [{itemId: item, sha256: digest}]});
  worker.wake();
  await until(async () => ["succeeded", "failed"].includes((await library.jobs.job(jobId)).state));
  const job = await library.jobs.job(jobId);
  assert.equal(job.state, "succeeded", job.error);
  assert.equal(job.result.findings[0].evidence[0].sha256, digest);
  assert.ok(resolved.has("west"));
});
