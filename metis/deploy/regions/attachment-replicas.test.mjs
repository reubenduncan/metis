import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {regionalAttachmentProbe} from "./attachment-replicas.mjs";

test("regional replica checks prove quorum bytes during the outage and block failback until all copies verify", async t => {
  const library = randomUUID();
  const objects = new Map();
  const observed = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://fixture").pathname;
    observed.push(path);
    const body = objects.get(path);
    if (!body) {
      res.writeHead(404, {"content-type": "application/xml"}).end("<Error><Code>NoSuchKey</Code></Error>");
      return;
    }
    res.writeHead(200, {"content-length": body.length}).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = {S3_ENDPOINT: `http://127.0.0.1:${server.address().port}`, ACCESS_KEY: "fixture", SECRET_KEY: "fixture"};
  const objectStores = ["west", "east", "third"].map(region => ({id: region + "-objects", region,
    storage: {bucket: region + "-bucket", region: "us-east-1", prefix: "attachments", endpointEnv: "S3_ENDPOINT",
      accessKeyEnv: "ACCESS_KEY", secretKeyEnv: "SECRET_KEY"}}));
  const config = {objectStores, attachmentWriteQuorum: 2};
  assert.throws(() => regionalAttachmentProbe({...config, objectStores: [...objectStores.slice(1), {id: "no-store"}]}, env),
    /one direct object storage location for each member/);
  const probe = regionalAttachmentProbe(config, env);
  t.after(() => probe.close());
  const file = body => ({digest: createHash("sha256").update(body).digest("hex"), size: body.length});
  const before = Buffer.from("attachment from before the outage"), during = Buffer.from("attachment from during the outage");
  const baseline = file(before), outage = file(during);
  function put(region, {digest}, body) {
    objects.set(`/${region}-bucket/attachments/libraries/${library}/${digest}`, body);
  }
  for (const {region} of objectStores) put(region, baseline, before);
  assert.equal(await probe.verify("baseline", library, [baseline], "west"), true);
  observed.length = 0;
  put("east", outage, during);
  assert.equal(await probe.verify("outage", library, [outage], "west"), false);
  assert.deepEqual(probe.evidence.outage.files[0].copies, [{id: "east-objects", state: "verified"}, {id: "third-objects", state: "missing"}]);
  assert.ok(observed.every(path => !path.startsWith("/west-bucket/")));
  put("third", outage, during);
  assert.equal(await probe.verify("outage", library, [outage], "west"), true);
  assert.equal(await probe.verify("restored", library, [baseline, outage], "west"), false);
  assert.deepEqual(probe.evidence.restored.files[1].copies[0], {id: "west-objects", state: "missing"});

  const corrupt = Buffer.from(during);
  corrupt[0] ^= 1;
  put("west", outage, corrupt);
  await assert.rejects(probe.verify("restored", library, [baseline, outage], "west"), /checksum or length mismatch on west-objects/);
  assert.equal(probe.evidence.restored.files[1].copies[0].state, "corrupt");
  put("west", outage, during);
  assert.equal(await probe.verify("restored", library, [baseline, outage], "west"), true);
  assert.ok(observed.every(path => path.includes(`/attachments/libraries/${library}/`)));
});
