import {WebSocket} from "ws";

export const heartbeatFrame = {type: "heartbeat", intervalMs: 15_000};

export function monitorLiveConnections(sockets, sendHeartbeat) {
  let ping = true;
  return setInterval(() => {
    ping = !ping;
    for (const socket of sockets.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (ping) {
        if (!socket.alive) { socket.terminate(); continue; }
        socket.alive = false;
        socket.ping();
      }
      if (socket.acceptsHeartbeat) sendHeartbeat(socket);
    }
  }, heartbeatFrame.intervalMs).unref();
}
