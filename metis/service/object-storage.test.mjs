import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {setTimeout as delay} from "node:timers/promises";
import {
  CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, ListObjectsV2Command,
  PutObjectCommand, S3Client
} from "@aws-sdk/client-s3";
import {openHosted} from "./hosted.mjs";
import {objectStorage, objectStorageConfig} from "./object-storage.mjs";
import {apiServer} from "./server.mjs";
import {pollWorker} from "./worker.mjs";

const region = "us-east-1";
const endpoint = process.env.METIS_TEST_S3_ENDPOINT;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const stream = bytes => Readable.from([bytes]);

test("object storage validates endpoint and credentials without embedding them in topology", () => {
  const base = {bucket: "metis-private", region};
  assert.deepEqual(objectStorageConfig(base, {}), {...base, prefix: "", forcePathStyle: false,
    endpoint: undefined, credentials: undefined});
  assert.throws(() => objectStorageConfig({...base, prefix: "../bad"}, {}), /Invalid bucket, region, prefix/);
  assert.throws(() => objectStorageConfig({...base, accessKeyEnv: "ACCESS"}, {ACCESS: "local"}), /environment variable/);
  for (const url of ["file:///tmp/objects", "https://secret@example.test", "https://example.test/?token=secret", "wrong"]) {
    assert.throws(() => objectStorageConfig({...base, endpointEnv: "ENDPOINT"}, {ENDPOINT: url}), /Invalid object storage endpoint/);
  }
});

async function bucketFixture(t) {
  const s3 = new S3Client({region, endpoint, forcePathStyle: true, maxAttempts: 1});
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
  return {s3, bucket, config: {region, endpoint, forcePathStyle: true, bucket, prefix: "west"}};
}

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

  assert.deepEqual(await blobs.put(digest, stream(bytes)), {size: bytes.length, digest});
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
  await operator.move(scope, "east");
  assert.deepEqual(await readFile(join(root, "east", scope, digest)), bytes);
  assert.deepEqual(await readFile(join(root, "east", scope, tailDigest)), tail);
  assert.deepEqual(await (await request(replica, tailPath, attach)).json(), linked);
  assert.equal((await (await request(replica, "/items/" + captured.id)).json()).data.attachments[0].sha256, tailDigest);
  assert.equal((await (await request(replica, "/items/" + item)).json()).data.title, "Shared PDF");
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
