import {WebSocketServer, WebSocket} from "ws";
import {ApiError, uuid} from "./errors.mjs";

// Wire messages are JSON. Binary Yjs updates use base64. A connection is
// confined to one library/note; the first frame authenticates the client.
export function serveNotes(server, resolveLibrary) {
  const sockets = new WebSocketServer({noServer: true, maxPayload: 360_000, perMessageDeflate: false});
  const groups = new Map();
  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 6_000_000) return socket.close(1013, "Reconnect to resync");
    socket.send(JSON.stringify(message));
  }
  async function refresh({library, hosted}, roomsToRefresh) {
    const batch = roomsToRefresh.filter(room => !room.loading && room.sockets.size);
    if (!batch.length) return;
    const clients = [...new Set(batch.flatMap(room => [...room.sockets]))];
    const ids = new Set(clients.filter(client => client.actor.role !== "owner").map(client => client.actor.id));
    for (const room of batch) room.loading = true;
    try {
      if (hosted && !await library.writable()) {
        for (const client of clients) client.close(1012, "Reconnect to the library");
        return;
      }
      const [revisions, active] = await Promise.all([
        library.noteRevisions(batch.map(room => room.id)),
        library.members.active([...ids])
      ]);
      const changed = batch.filter(room => [...room.sockets]
        .some(client => client.revision !== (revisions.get(room.id) ?? 0)));
      const states = changed.length ? await library.notes(changed.map(room => room.id)) : new Map();
      for (const room of batch) {
        const state = states.get(room.id);
        for (const client of room.sockets) {
          if (client.actor.role !== "owner" && !active.has(client.actor.id)) {
            // A new socket may have joined after the membership query began.
            if (ids.has(client.actor.id)) client.close(1008, "Library access has ended");
            continue;
          }
          if (!state || client.revision === state.revision) continue;
          send(client, {type: "snapshot", ...state});
          client.revision = state.revision;
        }
      }
    } catch {
      for (const room of batch) for (const client of room.sockets) client.close(1011, "Storage unavailable");
    } finally {
      for (const room of batch) room.loading = false;
    }
  }
  server.on("upgrade", (req, stream, head) => {
    const path = req.url?.split("/");
    if (path?.length === 5 && path[1] === "v1" && path[2] === "libraries" && path[4] === "events") return;
    if (path?.length !== 6 || path[1] !== "v1" || path[2] !== "libraries" ||
        path[4] !== "notes") return stream.destroy();
    try { uuid(path[3]); uuid(path[5]); } catch { return stream.destroy(); }
    const [, , , libraryId, , noteId] = path;
    sockets.handleUpgrade(req, stream, head, socket => {
      let room, group, key;
      let writing = false, authenticating = false;
      const timeout = setTimeout(() => {
        if (authenticating) socket.close(1013, "Library authentication is temporarily unavailable");
        else socket.close(1008, "Authentication required");
      }, 5000);
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearTimeout(timeout);
        room?.sockets.delete(socket);
        if (room && !room.sockets.size) group.rooms.delete(room.id);
        if (group && !group.rooms.size) groups.delete(key);
      });
      socket.on("message", async bytes => {
        try {
          const msg = JSON.parse(bytes.toString());
          if (!room) {
            if (authenticating || msg.type !== "auth" || typeof msg.token !== "string" ||
                msg.token.length < 32 || msg.token.length > 4096) {
              return socket.close(1008, "Unauthorized");
            }
            authenticating = true;
            const context = await resolveLibrary(libraryId);
            const actor = await context?.authenticate(msg.token);
            if (socket.readyState !== WebSocket.OPEN) return;
            if (!actor || actor.role === "capture") return socket.close(1008, "Unauthorized");
            socket.actor = actor;
            clearTimeout(timeout);
            key = (context.shard ?? "") + "/" + libraryId;
            group = groups.get(key) ?? {library: context.library, hosted: Boolean(context.shard), rooms: new Map()};
            groups.set(key, group);
            room = group.rooms.get(noteId) ?? {id: noteId, sockets: new Set(), loading: false};
            group.rooms.set(noteId, room);
            room.sockets.add(socket);
            await refresh(group, [room]);
          } else if (msg.type === "update" && typeof msg.update === "string" && !writing) {
            if (socket.actor.role === "reader") {
              send(socket, {type: "rejected", reason: "This credential is read-only"});
              return;
            }
            writing = true;
            const revision = await group.library.mergeNote(room.id, Buffer.from(msg.update, "base64"), socket.actor);
            writing = false;
            send(socket, {type: "ack", revision});
            await refresh(group, [room]);
          } else {
            socket.close(1008, "Expected one update at a time");
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 503) socket.close(1012, "Reconnect to the library");
          else if (error instanceof ApiError || error instanceof SyntaxError) socket.close(1008, "Invalid message or rejected update");
          else socket.close(1011, "Storage unavailable");
        }
      });
    });
  });
  // Observe writes handled by other service replicas and repair missed notifications.
  const poll = setInterval(() => {
    for (const group of groups.values()) {
      const active = [...group.rooms.values()];
      for (let i = 0; i < active.length; i += 200) void refresh(group, active.slice(i, i + 200));
    }
  }, 175);
  poll.unref();
  server.on("close", () => { clearInterval(poll); sockets.close(); });
  return () => { for (const client of sockets.clients) client.terminate(); };
}
