import {createConnection, createServer} from "node:net";
import {Transform} from "node:stream";

const latency = Number(process.env.METIS_HA_LINK_DELAY_MS ?? 30);
if (!Number.isInteger(latency) || latency < 0 || latency > 500) throw new Error("Invalid one-way fixture latency");

function wireDelay() {
  return new Transform({transform(chunk, _encoding, callback) {
    setTimeout(callback, latency, null, chunk);
  }});
}

// These ports connect the secondary gateway's private network to its dependencies.
for (const [port, host, upstreamPort] of [
  [5432, "router-secondary", 5432], [5433, "router-secondary", 5433],
  [5434, "east", 5432], [9000, "objects", 9000], [9001, "objects-secondary", 9000], [9002, "objects-tertiary", 9000]
]) {
  createServer(peer => {
    const upstream = createConnection({host, port: upstreamPort});
    const outbound = wireDelay(), inbound = wireDelay();
    const close = () => {
      peer.destroy();
      upstream.destroy();
      outbound.destroy();
      inbound.destroy();
    };
    peer.on("error", close).once("close", close);
    upstream.on("error", close).once("close", close);
    peer.pipe(outbound).pipe(upstream);
    upstream.pipe(inbound).pipe(peer);
  }).listen(port, "0.0.0.0");
}
