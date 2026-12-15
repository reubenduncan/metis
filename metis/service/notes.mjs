import {WebSocketServer, WebSocket} from "ws";
import * as Y from "yjs";
import {ApiError, uuid} from "./errors.mjs";
import {maxChangeWaitSeconds} from "./changes.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {authenticateSocket, socketCredential} from "./context.mjs";
import {memberAccessKey} from "./members.mjs";
import {heartbeatFrame, monitorLiveConnections} from "./live-heartbeat.mjs";

const maximumWriteBatch = 32;
const maximumPendingUpdates = 128;
const heartbeatMessage = JSON.stringify(heartbeatFrame);
const unavailable = () => new ApiError(503, "The shared note is temporarily unavailable", {retryAfter: 1});

export function noteWaitOptions(query) {
  for (const key of ["after", "wait", "vector"]) {
    if (query.getAll(key).length > 1) throw new ApiError(400, "Supply each note change parameter once");
  }
  const after = query.get("after"), wait = query.get("wait"), vector = query.get("vector");
  const revision = after === null ? undefined : Number(after);
  const seconds = wait === null ? 0 : Number(wait);
  if (after !== null && (!/^\d{1,16}$/.test(after) || !Number.isSafeInteger(revision))) throw new ApiError(400, "Invalid note revision");
  if (wait !== null && (!/^\d{1,2}$/.test(wait) || seconds < 1 || seconds > maxChangeWaitSeconds)) {
    throw new ApiError(400, `Supply a note wait between 1 and ${maxChangeWaitSeconds} seconds`);
  }
  let checkpoint;
  if (vector !== null) {
    if (revision === undefined || !/^[A-Za-z0-9_-]{1,4096}$/.test(vector)) throw new ApiError(400, "Invalid note state vector");
    const bytes = Buffer.from(vector, "base64url");
    try {
      if (bytes.toString("base64url") !== vector) throw new Error("Invalid encoding");
      Y.decodeStateVector(bytes);
    } catch { throw new ApiError(400, "Invalid note state vector"); }
    checkpoint = {revision, vector: bytes, key: revision + ":" + vector};
  }
  return {revision, seconds, checkpoint};
}

function snapshotFrame(state) { return JSON.stringify({type: "snapshot", ...state}); }

function deltaFrame(state, base, bytes) {
  const update = Buffer.from(Y.diffUpdate(bytes, base.vector)).toString("base64");
  const frame = JSON.stringify({type: "delta", baseRevision: base.revision, revision: state.revision, update});
  return frame.length < state.snapshot.length ? frame : null;
}

// Wire messages are JSON. Binary Yjs updates use base64. A connection is
// confined to one library/note; the first frame authenticates the client.
export function serveNotes(server, resolveLibrary, identity, ownsAlternateUpgrade, metrics, live, waitAdmission, upgradeHeaders) {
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
    let snapshot, bytes;
    const deltas = new Map();
    function frameFrom(base) {
      if (!state) return;
      if (base && base.revision < state.revision) {
        const key = base.key ?? base;
        if (!deltas.has(key)) {
          bytes ??= Buffer.from(state.snapshot, "base64");
          deltas.set(key, deltaFrame(state, base, bytes));
        }
        if (deltas.get(key)) return deltas.get(key);
      }
      return snapshot ??= snapshotFrame(state);
    }
    for (const client of room.sockets) {
      if (client.actor.role !== "owner" && !active.has(memberAccessKey(client.actor))) {
        // A new socket may have joined after the membership query began.
        if (ids.has(memberAccessKey(client.actor))) client.close(1008, "Library access has ended");
        continue;
      }
      if (!state || client.revision === state.revision) continue;
      if (client.acceptsDeltas) {
        if (room.checkpoint?.revision !== state.revision) {
          bytes ??= Buffer.from(state.snapshot, "base64");
          room.checkpoint = {revision: state.revision, vector: Y.encodeStateVectorFromUpdate(bytes)};
        }
      }
      if (send(client, frameFrom(client.checkpoint))) {
        client.revision = state.revision;
        if (client.acceptsDeltas) client.checkpoint = room.checkpoint;
      }
    }
    for (const waiter of room.waiters) {
      if (waiter.actor.role !== "owner" && !active.has(memberAccessKey(waiter.actor))) {
        if (ids.has(memberAccessKey(waiter.actor))) waiter.reject(new ApiError(401, "Library access has ended"));
      } else if (state && waiter.revision !== state.revision) waiter.resolve(frameFrom(waiter.checkpoint));
    }
  }
  function interrupt(room, code, reason) {
    for (const client of room.sockets) client.close(code, reason);
    for (const waiter of room.waiters) waiter.reject(unavailable());
  }
  async function refresh({library, hosted}, roomsToRefresh) {
    const batch = [];
    for (const room of roomsToRefresh) {
      if (!room.sockets.size && !room.waiters.size) continue;
      if (room.loading) room.pending = true;
      else batch.push(room);
    }
    if (!batch.length) return;
    const viewers = batch.map(room => [...room.sockets, ...room.waiters]);
    const clients = viewers.flat();
    const actors = clients.map(client => client.actor).filter(actor => actor.role !== "owner");
    const ids = new Set(actors.map(memberAccessKey));
    const known = new Map(batch.map((room, index) => {
      const [first, ...others] = viewers[index];
      const revision = first.revision;
      const common = others.every(client => client.revision === revision);
      return [room.id, common ? revision : undefined];
    }));
    for (const room of batch) room.loading = true;
    try {
      const {writable, states, active} = await library.noteFeed(known, actors);
      if (hosted && !writable) {
        for (const room of batch) interrupt(room, 1012, "Reconnect to the library");
        return;
      }
      for (const room of batch) distribute(room, states.get(room.id), ids, active);
    } catch {
      for (const room of batch) interrupt(room, 1011, "Storage unavailable");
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
  function roomFor(context, libraryId, noteId) {
    const key = (context.shard ?? "") + "/" + libraryId;
    let group = groups.get(key);
    if (!group) {
      const created = {key, library: context.library, shard: context.shard, hosted: Boolean(context.shard),
        rooms: new Map(), checkedAt: performance.now()};
      created.observer = context.library.observe?.((kind, id) => {
        if (kind === "access" || kind === "resync" || (kind === "notes" && !id)) refreshAll(created);
        else if (kind === "notes") {
          const room = created.rooms.get(id);
          if (room) void refresh(created, [room]);
        }
      });
      group = created;
      groups.set(key, group);
    }
    const room = group.rooms.get(noteId) ?? {id: noteId, sockets: new Set(), waiters: new Set(), loading: false};
    group.rooms.set(noteId, room);
    return {group, room};
  }
  function closeIdle(group, room) {
    if (room.sockets.size || room.waiters.size || group.rooms.get(room.id) !== room) return;
    group.rooms.delete(room.id);
    if (group.rooms.size) return;
    group.observer?.close();
    groups.delete(group.key);
  }
  async function follow(context, libraryId, noteId, actor, response, {revision, seconds, checkpoint}) {
    const {writable, states, active} = await context.library.noteFeed(new Map([[noteId, revision]]), actor.role === "owner" ? [] : [actor]);
    if (context.shard && !writable) throw unavailable();
    if (actor.role !== "owner" && !active.has(memberAccessKey(actor))) throw new ApiError(401, "Library access has ended");
    const state = states.get(noteId);
    if (state) {
      const delta = checkpoint && checkpoint.revision < state.revision && deltaFrame(state, checkpoint, Buffer.from(state.snapshot, "base64"));
      return delta || snapshotFrame(state);
    }
    if (!seconds || response.destroyed) return null;
    if (draining) throw unavailable();
    if (!waitAdmission.reserveNoteWait(response).accept(libraryId)) {
      throw new ApiError(429, "Library live connections are busy", {retryAfter: 1, capacity: "library"});
    }
    const {group, room} = roomFor(context, libraryId, noteId);
    const {promise, resolve, reject} = Promise.withResolvers();
    const waiter = {actor, revision, checkpoint, resolve, reject};
    const finish = () => resolve(null);
    room.waiters.add(waiter);
    response.once("close", finish);
    const timer = setTimeout(finish, seconds * 1000);
    // Recheck after joining so a write between the lookup and registration wakes this request.
    queueMicrotask(() => void refresh(group, [room]));
    try { return await promise; }
    finally {
      clearTimeout(timer);
      response.off("close", finish);
      room.waiters.delete(waiter);
      closeIdle(group, room);
    }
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
      let room, group;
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
        if (room?.sockets.delete(socket)) closeIdle(group, room);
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
            ({group, room} = roomFor(context, libraryId, noteId));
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
  return {changed, mergeUpdate, follow, async drain() {
    draining = true;
    for (const group of groups.values()) for (const room of group.rooms.values()) {
      for (const waiter of room.waiters) waiter.reject(unavailable());
    }
    await Promise.allSettled(pendingEdits);
    for (const client of sockets.clients) client.close(1012, "Reconnect to the library");
  }};
}
