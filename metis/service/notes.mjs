import {WebSocketServer, WebSocket} from "ws";
import * as Y from "yjs";
import {ApiError, uuid} from "./errors.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {authenticateSocket, socketCredential} from "./context.mjs";
import {memberAccessKey} from "./members.mjs";
import {heartbeatFrame, monitorLiveConnections} from "./live-heartbeat.mjs";

const maximumWriteBatch = 32;
const maximumPendingUpdates = 128;
const heartbeatMessage = JSON.stringify(heartbeatFrame);

// Wire messages are JSON. Binary Yjs updates use base64. A connection is
// confined to one library/note; the first frame authenticates the client.
export function serveNotes(server, resolveLibrary, identity, ownsAlternateUpgrade, metrics, live, upgradeHeaders) {
  const sockets = new WebSocketServer({noServer: true, maxPayload: 360_000, perMessageDeflate: false});
  sockets.on("headers", headers => headers.push(...upgradeHeaders));
  const groups = new Map();
  const writes = new Map();
  const pendingEdits = new Set();
  let draining = false;
  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 6_000_000) {
      socket.close(1013, "Reconnect to resync");
      return false;
    }
    socket.send(message);
    return true;
  }
  function distribute(room, state, ids, active) {
    let snapshotFrame, bytes;
    const deltas = new Map();
    for (const client of room.sockets) {
      if (client.actor.role !== "owner" && !active.has(memberAccessKey(client.actor))) {
        // A new socket may have joined after the membership query began.
        if (ids.has(memberAccessKey(client.actor))) client.close(1008, "Library access has ended");
        continue;
      }
      if (!state || client.revision === state.revision) continue;
      let frame;
      if (client.acceptsDeltas) {
        const base = client.checkpoint;
        if (room.checkpoint?.revision !== state.revision) {
          bytes ??= Buffer.from(state.snapshot, "base64");
          room.checkpoint = {revision: state.revision, vector: Y.encodeStateVectorFromUpdate(bytes)};
        }
        if (base && base.revision < state.revision) {
          if (!deltas.has(base)) {
            bytes ??= Buffer.from(state.snapshot, "base64");
            const update = Buffer.from(Y.diffUpdate(bytes, base.vector)).toString("base64");
            const delta = JSON.stringify({type: "delta", baseRevision: base.revision, revision: state.revision, update});
            deltas.set(base, delta.length < state.snapshot.length ? delta : null);
          }
          frame = deltas.get(base);
        }
      }
      if (!frame) {
        snapshotFrame ??= JSON.stringify({type: "snapshot", ...state});
        frame = snapshotFrame;
      }
      if (send(client, frame)) {
        client.revision = state.revision;
        if (client.acceptsDeltas) client.checkpoint = room.checkpoint;
      }
    }
  }
  async function refresh({library, hosted}, roomsToRefresh) {
    const batch = [];
    for (const room of roomsToRefresh) {
      if (!room.sockets.size) continue;
      if (room.loading) room.pending = true;
      else batch.push(room);
    }
    if (!batch.length) return;
    const clients = [...new Set(batch.flatMap(room => [...room.sockets]))];
    const actors = clients.map(client => client.actor).filter(actor => actor.role !== "owner");
    const ids = new Set(actors.map(memberAccessKey));
    const known = new Map(batch.map(room => {
      const revision = room.sockets.values().next().value.revision;
      const common = [...room.sockets].every(client => client.revision === revision);
      return [room.id, common ? revision : undefined];
    }));
    for (const room of batch) room.loading = true;
    try {
      const {writable, states, active} = await library.noteFeed(known, actors);
      if (hosted && !writable) {
        for (const client of clients) client.close(1012, "Reconnect to the library");
        return;
      }
      for (const room of batch) distribute(room, states.get(room.id), ids, active);
    } catch {
      for (const room of batch) for (const client of room.sockets) client.close(1011, "Storage unavailable");
    } finally {
      const pending = [];
      for (const room of batch) {
        room.loading = false;
        if (room.pending) pending.push(room);
        room.pending = false;
      }
      if (pending.length) setImmediate(() => void refresh({library, hosted}, pending));
    }
  }
  function refreshAll(group) {
    group.checkedAt = performance.now();
    const active = [...group.rooms.values()];
    for (let i = 0; i < active.length; i += 200) void refresh(group, active.slice(i, i + 200));
  }
  function changed(libraryId, noteId, shard) {
    const group = groups.get((shard ?? "") + "/" + libraryId);
    const room = group?.rooms.get(noteId);
    if (!room) return;
    if (group.observer?.connected()) group.observer.wake?.();
    else void refresh(group, [room]);
  }
  async function flushEdits(context, libraryId, noteId, key, queue) {
    while (queue.length) {
      const batch = queue.splice(0, maximumWriteBatch);
      try {
        const results = await context.library.mergeNoteBatch(noteId, batch.map(entry => entry.edit));
        for (const [index, {resolve, reject}] of batch.entries()) {
          const {revision, error} = results[index];
          if (error) reject(error);
          else resolve(revision);
        }
        if (results.some(result => !result.error)) changed(libraryId, noteId, context.shard);
      } catch (error) {
        for (const entry of batch) entry.reject(error);
      }
    }
    writes.delete(key);
  }
  function mergeUpdate(context, libraryId, noteId, update, actor) {
    const key = (context.shard ?? "") + "/" + libraryId + "/" + noteId;
    let queue = writes.get(key);
    if (!queue) {
      queue = [];
      writes.set(key, queue);
      // Give updates already arriving on other connections one turn to join the write.
      setImmediate(() => void flushEdits(context, libraryId, noteId, key, queue));
    }
    if (queue.length >= maximumPendingUpdates) throw new ApiError(503, "Note updates are temporarily busy");
    return new Promise((resolve, reject) => queue.push({edit: {update, actor}, resolve, reject}));
  }
  server.on("upgrade", (req, stream, head) => {
    if (ownsAlternateUpgrade?.(req)) return;
    const path = req.url?.split("/");
    if (path?.length === 5 && path[1] === "v1" && path[2] === "libraries" && path[4] === "events") return;
    if (path?.length !== 6 || path[1] !== "v1" || path[2] !== "libraries" ||
        path[4] !== "notes") return stream.destroy();
    try { uuid(path[3]); uuid(path[5]); } catch { return stream.destroy(); }
    const [, , , libraryId, , noteId] = path;
    const slot = live?.reserve(stream);
    if (live && !slot) return;
    sockets.handleUpgrade(req, stream, head, socket => {
      const authenticated = metrics?.socket("notes", socket);
      let room, group, key;
      let writing = false, authenticating = false;
      socket.alive = true;
      const timeout = setTimeout(() => {
        if (authenticating) socket.close(1013, "Library authentication is temporarily unavailable");
        else socket.close(1008, "Authentication required");
      }, 5000);
      socket.on("error", () => socket.terminate());
      socket.on("pong", () => { socket.alive = true; });
      socket.on("close", () => {
        clearTimeout(timeout);
        room?.sockets.delete(socket);
        if (room && !room.sockets.size) group.rooms.delete(room.id);
        if (group && !group.rooms.size) {
          group.observer?.close();
          groups.delete(key);
        }
      });
      socket.on("message", async bytes => {
        if (draining) return;
        let finish;
        try {
          const msg = JSON.parse(bytes.toString());
          if (!room) {
            if (authenticating || !socketCredential(msg) ||
                (msg.deltas !== undefined && typeof msg.deltas !== "boolean") ||
                (msg.heartbeat !== undefined && typeof msg.heartbeat !== "boolean")) {
              return socket.close(1008, "Unauthorized");
            }
            authenticating = true;
            finish = slot?.begin();
            const context = await resolveLibrary(libraryId);
            if (socket.readyState !== WebSocket.OPEN) return;
            const actor = await authenticateSocket(context, identity, req, msg);
            if (socket.readyState !== WebSocket.OPEN) return;
            if (!actor || actor.role === "capture") return socket.close(1008, "Unauthorized");
            if (slot && !slot.accept(libraryId)) return socket.close(1013, "Library live connections are busy");
            socket.actor = actor;
            socket.acceptsDeltas = msg.deltas === true;
            socket.acceptsHeartbeat = msg.heartbeat === true;
            clearTimeout(timeout);
            key = (context.shard ?? "") + "/" + libraryId;
            group = groups.get(key);
            if (!group) {
              const created = {library: context.library, shard: context.shard, hosted: Boolean(context.shard),
                rooms: new Map(), checkedAt: performance.now()};
              created.observer = context.library.observe?.((kind, id) => {
                if (kind === "access" || kind === "resync" || (kind === "notes" && !id)) refreshAll(created);
                else if (kind === "notes") {
                  const changed = created.rooms.get(id);
                  if (changed) void refresh(created, [changed]);
                }
              });
              group = created;
              groups.set(key, group);
            }
            room = group.rooms.get(noteId) ?? {id: noteId, sockets: new Set(), loading: false};
            group.rooms.set(noteId, room);
            room.sockets.add(socket);
            authenticated?.();
            if (socket.acceptsHeartbeat) send(socket, heartbeatMessage);
            await refresh(group, [room]);
          } else if (msg.type === "update" && typeof msg.update === "string" && !writing) {
            if (socket.actor.role === "reader") {
              send(socket, JSON.stringify({type: "rejected", reason: "This credential is read-only"}));
              return;
            }
            writing = true;
            const saved = mergeUpdate(group, libraryId, noteId, Buffer.from(msg.update, "base64"), socket.actor);
            pendingEdits.add(saved);
            try {
              const revision = await saved;
              writing = false;
              send(socket, JSON.stringify({type: "ack", revision}));
            } finally { pendingEdits.delete(saved); }
          } else {
            socket.close(1008, "Expected one update at a time");
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 503) socket.close(1012, "Reconnect to the library");
          else if (error instanceof ApiError || error instanceof SyntaxError) socket.close(1008, "Invalid message or rejected update");
          else socket.close(1011, "Storage unavailable");
        } finally { finish?.(); }
      });
    });
  });
  // Poll without a listener and periodically reconcile while it is online.
  const poll = setInterval(() => {
    const now = performance.now();
    for (const group of groups.values()) {
      if (!group.observer?.connected() || now - group.checkedAt >= liveRecheckMs) refreshAll(group);
    }
  }, 175);
  const heartbeat = monitorLiveConnections(sockets, socket => send(socket, heartbeatMessage));
  poll.unref();
  server.on("close", () => { clearInterval(poll); clearInterval(heartbeat); sockets.close(); });
  return {changed, mergeUpdate, async drain() {
    draining = true;
    await Promise.allSettled(pendingEdits);
    for (const client of sockets.clients) client.close(1012, "Reconnect to the library");
  }};
}
