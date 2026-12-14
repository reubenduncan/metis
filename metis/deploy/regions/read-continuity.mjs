import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";

export const regionHeader = "x-metis-gateway-region";
const sampleIntervalMs = 250;

export function referenceCanary(original, updated, phase) {
  let latest = original.revision;
  return (bytes, _response, started) => {
    const record = JSON.parse(bytes.toString("utf8"));
    const minimum = started >= (phase.writeAcknowledged ?? Infinity) ? updated.revision : latest;
    assert.ok(record.revision >= minimum, "The reference read regressed to an earlier revision");
    if (record.revision === original.revision) assert.deepEqual(record, original, "The acknowledged reference changed");
    else {
      assert.ok(phase.writeStarted !== undefined, "The reference changed before the drill sent an edit");
      assert.deepEqual(record, updated, "Reference content did not match the known edit");
    }
    latest = record.revision;
  };
}

export function verifyAttachmentRange(response, bytes, file, hash) {
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("etag"), '"' + hash + '"');
  assert.equal(response.headers.get("content-range"), "bytes 3-14/" + file.length);
  assert.deepEqual(bytes, file.subarray(3, 15));
}

export function readSummary(samples, phase, secondary) {
  const successful = samples.filter(sample => sample.region);
  const restored = successful.find(sample => sample.region === secondary && sample.started >= phase.primaryLost);
  const unavailable = samples.filter(sample => sample.failure);
  const failures = {};
  for (const {failure} of unavailable) failures[failure] = (failures[failure] ?? 0) + 1;
  const ends = [...successful.map(sample => sample.finished), samples.at(-1)?.finished];
  const gaps = ends.slice(1).map((end, index) => end - ends[index]);
  return {attempts: samples.length, unavailable: unavailable.length, failures,
    unavailableAfterWriteRecovery: phase.writeAcknowledged === undefined ? null
      : unavailable.filter(sample => sample.started >= phase.writeAcknowledged).length,
    survivingGatewayReads: successful.filter(sample => sample.region === secondary).length,
    recoveryMs: restored ? Math.round(restored.finished - phase.primaryLost) : null,
    longestReadGapMs: successful.length ? Math.round(Math.max(...gaps)) : null};
}

export function readProbe({name, request, status, verify, primary, secondary, phase}) {
  const samples = [];
  async function sample(signal) {
    const started = performance.now();
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const response = await request(timeout).catch(() => null);
    if (signal.aborted) return;
    if (!response) samples.push({started, finished: performance.now(), failure: "transport"});
    else if (response.status !== status) {
      await response.body?.cancel().catch(() => {});
      if (signal.aborted) return;
      samples.push({started, finished: performance.now(), failure: "http" + response.status});
      assert.ok([502, 503, 504].includes(response.status), `${name} returned HTTP ${response.status}`);
    } else {
      const bytes = await response.arrayBuffer().catch(() => null);
      if (signal.aborted) return;
      if (!bytes) samples.push({started, finished: performance.now(), failure: "transport"});
      else {
        const region = response.headers.get(regionHeader);
        try {
          assert.ok(region === primary || region === secondary, `${name} omitted a known gateway region`);
          if (started >= (phase.primaryLost ?? Infinity)) {
            assert.equal(region, secondary, `${name} used the primary gateway after its outage was detected`);
          }
          verify(Buffer.from(bytes), response, started);
        } catch (error) {
          samples.push({started, finished: performance.now(), failure: "invalidResponse"});
          throw error;
        }
        samples.push({started, finished: performance.now(), region});
      }
    }
    return performance.now() - started;
  }
  return {
    async baseline(signal) {
      await sample(signal);
      assert.equal(samples.at(-1)?.region, primary, `${name} must start on the primary gateway`);
    },
    async run(signal) {
      while (!signal.aborted) {
        const elapsed = await sample(signal);
        if (!signal.aborted) await delay(Math.max(0, sampleIntervalMs - elapsed), undefined, {signal}).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    },
    healthyAfterWrite() {
      const last = samples.at(-1);
      return last?.region === secondary && last.started >= phase.writeAcknowledged;
    },
    report: () => readSummary(samples, phase, secondary)
  };
}
