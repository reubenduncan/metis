import {WebSocketServer, WebSocket} from "ws";
import {uuid} from "./library.mjs";

// Wire messages are JSON. Binary Yjs updates use base64. A connection is
// confined to one library/note; the first frame authenticates the client.
export function serveNotes(server, library, libraryId, validToken) {
  const sockets = new WebSocketServer({noServer: true, maxPayload: 360_000, perMessageDeflate: false});
  const rooms = new Map();
  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 6_000_000) return socket.close(1013, "Reconnect to resync");
    socket.send(JSON.stringify(message));
  }
  async function refresh(room) {
    if (room.loading || !room.sockets.size) return;
    room.loading = true;
    try {
      const state = await library.note(room.id);
      for (const client of room.sockets) {
        if (client.revision === state.revision) continue;
        send(client, {type: "snapshot", ...state});
        client.revision = state.revision;
      }
    } catch {
      for (const client of room.sockets) client.close(1011, "Storage unavailable");
    } finally {
      room.loading = false;
    }
  }
  server.on("upgrade", (req, stream, head) => {
    const path = req.url?.split("/");
    if (path?.length !== 6 || path[1] !== "v1" || path[2] !== "libraries" ||
        path[3] !== libraryId || path[4] !== "notes") return stream.destroy();
    try { uuid(path[5]); } catch { return stream.destroy(); }
    sockets.handleUpgrade(req, stream, head, socket => {
      let room;
      let writing = false;
      const timeout = setTimeout(() => socket.close(1008, "Authentication required"), 5000);
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearTimeout(timeout);
        room?.sockets.delete(socket);
        if (room && !room.sockets.size) rooms.delete(room.id);
      });
      socket.on("message", async bytes => {
        try {
          const msg = JSON.parse(bytes.toString());
          if (!room) {
            if (msg.type !== "auth" || typeof msg.token !== "string" || !validToken(msg.token)) {
              return socket.close(1008, "Unauthorized");
            }
            clearTimeout(timeout);
            room = rooms.get(path[5]) ?? {id: path[5], sockets: new Set(), loading: false};
            rooms.set(room.id, room);
            room.sockets.add(socket);
            await refresh(room);
          } else if (msg.type === "update" && typeof msg.update === "string" && !writing) {
            writing = true;
            const revision = await library.mergeNote(room.id, Buffer.from(msg.update, "base64"));
            writing = false;
            send(socket, {type: "ack", revision});
            await refresh(room);
          } else {
            socket.close(1008, "Expected one update at a time");
          }
        } catch {
          socket.close(1008, "Invalid message or rejected update");
        }
      });
    });
  });
  // Observe writes handled by other service replicas and repair missed notifications.
  const poll = setInterval(() => { for (const room of rooms.values()) void refresh(room); }, 250);
  poll.unref();
  server.on("close", () => { clearInterval(poll); sockets.close(); });
  return () => { for (const client of sockets.clients) client.terminate(); };
}
