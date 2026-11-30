import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import net from "node:net";
import {findMysql} from "./mysql-distribution.mjs";
import {startDesktop} from "./runtime.mjs";

test("private MySQL initializes, handles port conflicts and reopens durable reference data", {timeout: 120000}, async t => {
  const profile = await mkdtemp(join(tmpdir(), "metis-desktop-test-"));
  const basedir = process.env.METIS_MYSQL_HOME;
  const distribution = basedir ? await findMysql(basedir) : {};
  const options = {profile, binary: process.env.METIS_MYSQLD ?? distribution.binary ?? "mysqld", basedir,
    messages: process.env.METIS_MYSQL_MESSAGES ?? distribution.messages};
  let runtime;
  t.after(async () => { if (runtime) await runtime.close(); await rm(profile, {recursive: true, force: true}); });
  runtime = await startDesktop(options);
  await assert.rejects(startDesktop(options), {code: "ELOCKED"});
  const id = randomUUID();
  const url = runtime.url + "/v1/libraries/" + runtime.library + "/items/" + id;
  const headers = {authorization: "Bearer " + runtime.token, "idempotency-key": randomUUID(), "content-type": "application/json"};
  const put = await fetch(url, {method: "PUT", headers, body: JSON.stringify({baseRevision: 0, data: {type: "book", title: "Offline library"}})});
  assert.equal(put.status, 200);
  const receipt = await put.json();
  const port = Number(new URL(runtime.url).port);
  await runtime.close();
  runtime = null;
  const other = net.createServer();
  other.listen(port, "127.0.0.1");
  await once(other, "listening");
  try { await assert.rejects(startDesktop(options), {code: "EADDRINUSE"}); }
  finally { await new Promise(resolve => other.close(resolve)); }
  runtime = await startDesktop(options);
  assert.equal(Number(new URL(runtime.url).port), port);
  assert.equal((await (await fetch(url, {headers})).json()).revision, receipt.revision);
  const pid = Number((await readFile(join(profile, "mysql.pid"), "utf8")).trim());
  process.kill(pid, "SIGKILL");
  await runtime.close();
  runtime = await startDesktop(options);
  assert.equal((await (await fetch(url, {headers})).json()).data.title, "Offline library");
});
