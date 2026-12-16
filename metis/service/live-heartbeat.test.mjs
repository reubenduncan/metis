import assert from "node:assert/strict";
import test from "node:test";
import {WebSocket} from "ws";
import {heartbeatFrame, monitorLiveConnections} from "./live-heartbeat.mjs";

test("JSON heartbeats are opt-in and transport pings still close unresponsive sockets", t => {
  t.mock.timers.enable({apis: ["setInterval"]});
  const socket = acceptsHeartbeat => ({
    acceptsHeartbeat, alive: true, readyState: WebSocket.OPEN, pings: 0,
    ping() { this.pings++; },
    terminate() { this.readyState = WebSocket.CLOSED; }
  });
  const opted = socket(true), legacy = socket(false), frames = [];
  const timer = monitorLiveConnections({clients: new Set([opted, legacy])}, client => frames.push(client));
  t.after(() => clearInterval(timer));
  const {intervalMs} = heartbeatFrame;
  t.mock.timers.tick(intervalMs);
  assert.deepEqual(frames, [opted]);
  assert.equal(opted.pings, 0);
  t.mock.timers.tick(intervalMs);
  assert.equal(opted.pings, 1);
  assert.equal(legacy.pings, 1);
  legacy.alive = true;
  t.mock.timers.tick(intervalMs);
  t.mock.timers.tick(intervalMs);
  assert.equal(legacy.pings, 2);
  assert.equal(opted.readyState, WebSocket.CLOSED);
  assert.deepEqual(frames, [opted, opted, opted]);
});
