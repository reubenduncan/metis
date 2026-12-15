import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {dependencyStatuses, regionalDependencyProbe} from "./dependencies.mjs";

function fixture() {
  const members = (prefix, path) => ["west", "east", "witness"].map(region => {
    const id = prefix + "-" + region;
    return {id, region, url: "https://" + id + ".example.test" + path};
  });
  const config = {
    directory: members("directory", "/"),
    shard: members("shard", "/"),
    witnesses: members("consensus", "/readyz"),
    objectStores: members("object-store", "/health/live"),
    attachmentWriteQuorum: 2
  };
  const roles = new Set(["directory-west", "shard-west"]);
  const down = new Map(), lagging = new Set();
  let samples = 0;
  const observe = async urls => {
    samples++;
    return urls.map(url => {
      const {hostname, pathname, search} = new URL(url);
      const id = hostname.split(".")[0];
      if (down.has(id)) return down.get(id);
      if (pathname === "/primary") return roles.has(id) ? 200 : 503;
      if (pathname === "/replica") {
        assert.equal(search, "?lag=0&check_timeline=true");
        return lagging.has(id) || roles.has(id) ? 503 : 200;
      }
      return 200;
    });
  };
  return {config, observe, roles, down, lagging, samples: () => samples};
}

test("the dependency probe requires both database promotions and records the lost region's quorum members", async () => {
  const {config, observe, roles, down, lagging} = fixture();
  const probe = regionalDependencyProbe(config, observe);
  await probe.baseline("west");
  assert.equal(await probe.outage(), false, "A gateway outage alone does not exercise the dependencies");

  for (const id of ["directory-west", "shard-west", "consensus-west", "object-store-west"]) down.set(id, 0);
  assert.equal(await probe.outage(), false, "Both PostgreSQL clusters must promote");
  roles.add("directory-east");
  assert.equal(await probe.outage(), false, "A live directory writer cannot substitute for the shard writer");
  roles.add("shard-east");
  down.set("object-store-witness", 503);
  assert.equal(await probe.outage(), false, "An available object store is insufficient below quorum");
  down.delete("object-store-witness");
  down.set("consensus-witness", 503);
  assert.equal(await probe.outage(), false, "There must be a ready majority of witnesses");
  down.delete("consensus-witness");
  assert.equal(await probe.outage(), true);
  assert.deepEqual(probe.evidence.outage.directory.filter(member => member.primary === 200).map(member => member.id), ["directory-east"]);

  down.clear();
  roles.delete("directory-west");
  roles.delete("shard-west");
  lagging.add("shard-west");
  assert.equal(await probe.restored(), false);
  lagging.clear();
  assert.equal(await probe.restored(), true);
  assert.equal(probe.evidence.restored.shard.find(member => member.id === "shard-west").caughtUpReplica, 200);
});

test("the dependency probe rejects invalid health responses, duplicate writers and impossible failure domains", async () => {
  const {config, observe, roles, down, samples} = fixture();
  config.objectStores[1].region = "west";
  const invalid = regionalDependencyProbe(config, observe);
  await assert.rejects(invalid.baseline("west"), /Too few attachment stores outside the failed region/);
  assert.equal(samples(), 0);
  config.objectStores[1].region = "east";
  const probe = regionalDependencyProbe(config, observe);
  await probe.baseline("west");
  down.set("object-store-west", 401);
  await assert.rejects(probe.outage(), /Unexpected health status 401 for object-store-west/);
  down.clear();
  roles.add("directory-east");
  await assert.rejects(probe.outage(), /More than one writable PostgreSQL member observed for directory/);
});

test("the dependency observer samples each endpoint directly and retains transport failures", async t => {
  const server = createServer((request, response) => {
    if (request.url === "/unavailable") return request.socket.destroy();
    if (request.url === "/redirect") response.writeHead(302, {location: "/ready"});
    response.end("Health response");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = "http://127.0.0.1:" + server.address().port;
  assert.deepEqual(await dependencyStatuses(["/ready", "/redirect", "/unavailable"].map(path => origin + path)), [200, 302, 0]);
});
