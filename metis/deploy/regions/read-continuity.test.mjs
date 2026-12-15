import assert from "node:assert/strict";
import test from "node:test";
import {readProbe, readSummary, referenceCanary, regionHeader, verifyAttachmentRange} from "./read-continuity.mjs";

const original = {id: "reference", revision: 1, data: {title: "Before", attachments: [{sha256: "digest"}]}};
const updated = {...original, revision: 2, data: {...original.data, title: "After"}};
const json = value => Buffer.from(JSON.stringify(value));

test("reference reads reject torn edits and cannot regress after observing a newer revision", () => {
  const phase = {};
  const verify = referenceCanary(original, updated, phase);
  verify(json(original), null, 100);
  assert.throws(() => verify(json(updated), null, 110), /before the drill sent an edit/);
  phase.writeStarted = 120;
  assert.throws(() => verify(json({...updated, data: original.data}), null, 130), /did not match the known edit/);
  verify(json(updated), null, 130);
  assert.throws(() => verify(json(original), null, 140), /regressed to an earlier revision/);
});

test("a request started after the write acknowledgement must see the new revision", () => {
  const verify = referenceCanary(original, updated, {writeStarted: 100, writeAcknowledged: 150});
  verify(json(original), null, 149);
  assert.throws(() => verify(json(original), null, 150), /regressed to an earlier revision/);
  verify(json(updated), null, 151);
});

test("reference reads verify the failback edit and require it once acknowledged", () => {
  const record = {...updated, revision: 3, data: {...updated.data, title: "Returned"}};
  const phase = {writeStarted: 100, writeAcknowledged: 150};
  const verify = referenceCanary(original, updated, phase);
  verify(json(updated), null, 151);
  assert.throws(() => verify(json(record), null, 152), /did not match the known edit/);
  phase.returning = {record, acknowledged: 200};
  verify(json(updated), null, 199);
  assert.throws(() => verify(json(updated), null, 200), /regressed to an earlier revision/);
  assert.throws(() => verify(json({...record, data: updated.data}), null, 201), /did not match the failback edit/);
  verify(json(record), null, 202);
});

test("a successful read from the departed gateway fails the outage probe", async () => {
  const phase = {};
  const controller = new AbortController();
  const probe = readProbe({name: "Reference read", status: 200, primary: "west", secondary: "east", phase,
    request: async () => new Response(json(original), {headers: {[regionHeader]: "west"}}),
    verify: referenceCanary(original, updated, phase)});
  await probe.baseline(controller.signal);
  phase.primaryLost = performance.now();
  await assert.rejects(probe.run(controller.signal), /used the primary gateway after/);
  assert.deepEqual(probe.report().failures, {invalidResponse: 1});
});

test("a surviving gateway response fails once the edge has routed back", async () => {
  const phase = {primaryLost: 0, routeStarted: 1, returningRegion: "west"};
  const controller = new AbortController();
  let region = "west";
  const probe = readProbe({name: "Reference read", status: 200, primary: "west", secondary: "east", phase,
    request: async () => new Response(json(original), {headers: {[regionHeader]: region}}),
    verify: referenceCanary(original, updated, phase)});
  await probe.baseline(controller.signal);
  assert.equal(probe.report().failback.returnedGatewayReads, 1);
  phase.routeConfirmed = performance.now();
  region = "east";
  await assert.rejects(probe.run(controller.signal), /used the surviving gateway after the edge routed back/);
  assert.equal(probe.report().failback.unavailable, 1);
});

test("attachment range reads verify their bytes as well as the digest and range headers", () => {
  const file = Buffer.from("Expected attachment content");
  const bytes = file.subarray(3, 15);
  const response = new Response(null, {status: 206, headers: {etag: '"digest"', "content-range": "bytes 3-14/" + file.length}});
  verifyAttachmentRange(response, bytes, file, "digest");
  const corrupted = Buffer.from(bytes);
  corrupted[0] ^= 1;
  assert.throws(() => verifyAttachmentRange(response, corrupted, file, "digest"), {code: "ERR_ASSERTION"});
});

test("unexpected read failures identify the gateway when its region is present", async () => {
  const controller = new AbortController();
  for (const [headers, expected] of [[{[regionHeader]: "east"}, "gateway east"], [{}, "an unlabelled responder"]]) {
    const probe = readProbe({name: "Attachment read", status: 206, primary: "west", secondary: "east", phase: {},
      request: async () => new Response(null, {status: 500, headers})});
    await assert.rejects(probe.run(controller.signal), {message: `Attachment read returned HTTP 500 from ${expected}`});
    assert.deepEqual(probe.report().failures, {http500: 1});
  }
});

test("the continuity report counts failures through recovery and records later interruptions", () => {
  const samples = [
    {started: 0, finished: 10, region: "west"},
    {started: 100, finished: 110, failure: "http503"},
    {started: 200, finished: 250, failure: "transport"},
    {started: 300, finished: 360, region: "east"},
    {started: 450, finished: 510, failure: "http503"},
    {started: 550, finished: 610, region: "east"}
  ];
  assert.deepEqual(readSummary(samples, {primaryLost: 150, writeAcknowledged: 400}, "east"), {
    attempts: 6, unavailable: 3, failures: {http503: 2, transport: 1}, unavailableAfterWriteRecovery: 1,
    survivingGatewayReads: 2, recoveryMs: 210, longestReadGapMs: 350
  });
  samples.push({started: 650, finished: 710, region: "west"});
  assert.deepEqual(readSummary(samples, {primaryLost: 150, writeAcknowledged: 400, routeStarted: 425, returningRegion: "west"}, "east").failback,
    {attempts: 3, unavailable: 1, returnedGatewayReads: 1, firstReturnedReadMs: 285});
});

test("a failed recovery retains the read attempts and the observed gap", () => {
  const samples = [
    {started: 50, finished: 75, region: "west"},
    {started: 100, finished: 120, failure: "http502"},
    {started: 150, finished: 200, failure: "transport"}
  ];
  assert.deepEqual(readSummary(samples, {primaryLost: 120}, "east"), {
    attempts: 3, unavailable: 2, failures: {http502: 1, transport: 1}, unavailableAfterWriteRecovery: null,
    survivingGatewayReads: 0, recoveryMs: null, longestReadGapMs: 125
  });
});
