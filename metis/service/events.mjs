import {WebSocket, WebSocketServer} from "ws";
import {ApiError, uuid} from "./errors.mjs";
import {parseCursor} from "./changes.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {presenceFeed} from "./presence-feed.mjs";
import {authenticateSocket, socketCredential} from "./context.mjs";
import {memberAccessKey} from "./members.mjs";
import {heartbeatFrame, monitorLiveConnections} from "./live-heartbeat.mjs";

export function serveEvents(server, resolveLibrary, identity, metrics, live) {
  const sockets = new WebSocketServer({noServer: true, maxPayload: 8192, perMessageDeflate: false});
  const groups = new Map();

  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 1_000_000) {
      socket.close(1013, "Reconnect from the last cursor");
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }

  async function pump(group) {
    if (!group.clients.size) return;
    if (group.running) {
      group.pending = true;
      return;
    }
    group.running = true;
    group.checkedAt = performance.now();
    try {
      const clients = [...group.clients];
      if (group.hosted && !await group.library.writable()) {
        for (const socket of clients) socket.close(1012, "Reconnect to the library");
        return;
      }
      const nonOwners = clients.filter(socket => socket.actor.role !== "owner");
      const active = await group.library.members.active(nonOwners.map(socket => socket.actor));
      if (!group.observer?.connected()) void group.presence.refresh(active);
      const ranges = new Map();
      for (const socket of clients) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (socket.actor.role !== "owner" && !active.has(memberAccessKey(socket.actor))) {
          socket.close(1008, "Library access has ended");
          continue;
        }
        const key = socket.cursor;
        if (!ranges.has(key)) ranges.set(key, []);
        ranges.get(key).push(socket);
      }
      // Round robin for distinct cursors keeps a deep replay from holding up
      // current subscribers. Clients with the same cursor share a SQL query.
      const cursors = [...ranges.keys()];
      const count = Math.min(8, cursors.length);
      group.replaying = cursors.length > count;
      const start = group.offset % (cursors.length || 1);
      group.offset = start + count;
      for (let i = 0; i < count; i++) {
        const after = cursors[(start + i) % cursors.length];
        const events = await group.library.changes(after);
        if (!events.length) continue;
        if (events.length === 100) group.replaying = true;
        const cursor = events.at(-1).cursor;
        for (const socket of ranges.get(after)) {
          if (send(socket, {type: "changes", cursor, changes: events})) socket.cursor = cursor;
        }
      }
    } catch {
      for (const socket of group.clients) socket.close(1011, "Change feed is unavailable");
    } finally {
      group.running = false;
      if (group.pending) {
        group.pending = false;
        setImmediate(() => void pump(group));
      }
    }
  }

  server.on("upgrade", (req, stream, head) => {
    const path = req.url?.split("/");
    if (path?.length !== 5 || path[1] !== "v1" || path[2] !== "libraries" || path[4] !== "events") return;
    const libraryId = path[3];
    try { uuid(libraryId); } catch { return stream.destroy(); }
    const slot = live?.reserve(stream);
    if (live && !slot) return;

    sockets.handleUpgrade(req, stream, head, socket => {
      const authenticated = metrics?.socket("events", socket);
      let group, key, authenticating = false;
      socket.alive = true;
      const timeout = setTimeout(() => {
        if (authenticating) socket.close(1013, "Library authentication is temporarily unavailable");
        else socket.close(1008, "Authentication required");
      }, 5000);
      socket.on("error", () => socket.terminate());
      socket.on("pong", () => { socket.alive = true; });
      socket.on("close", () => {
        clearTimeout(timeout);
        group?.presence.close(socket);
        group?.clients.delete(socket);
        if (group && !group.clients.size) {
          group.observer?.close();
          groups.delete(key);
        }
      });
      socket.on("message", async raw => {
        let finish;
        try {
          const message = JSON.parse(raw.toString());
          if (!message || typeof message !== "object") throw new ApiError(400, "Invalid event message");
          if (socket.actor) {
            if (!socket.presence || message.type !== "focus") throw new ApiError(400, "Expected reference focus");
            group.presence.focus(socket, message.item === null ? null : uuid(message.item));
            return;
          }
          if (authenticating || !socketCredential(message) ||
              (message.presence !== undefined && typeof message.presence !== "boolean") ||
              (message.heartbeat !== undefined && typeof message.heartbeat !== "boolean")) throw new ApiError(400, "Expected authentication");
          authenticating = true;
          finish = slot?.begin();
          const context = await resolveLibrary(libraryId);
          if (socket.readyState !== WebSocket.OPEN) return;
          const actor = await authenticateSocket(context, identity, req, message);
          if (socket.readyState !== WebSocket.OPEN) return;
          if (!actor || actor.role === "capture") throw new ApiError(401, "Unauthorized");
          const head = await context.library.changeCursor();
          const after = message.after ?? head;
          if (parseCursor(after) > parseCursor(head)) throw new ApiError(400, "Change cursor is ahead of this library");
          if (socket.readyState !== WebSocket.OPEN) return;
          if (slot && !slot.accept(libraryId)) return socket.close(1013, "Library live connections are busy");
          const presence = message.presence === true;
          if (!send(socket, {type: "ready", cursor: after, ...(presence && {presence: true})})) return;

          clearTimeout(timeout);
          socket.actor = actor;
          socket.presence = presence;
          socket.acceptsHeartbeat = message.heartbeat === true;
          if (socket.acceptsHeartbeat) send(socket, heartbeatFrame);
          socket.cursor = String(parseCursor(after));
          key = (context.shard ?? "") + "/" + libraryId;
          group = groups.get(key);
          if (!group) {
            const created = {library: context.library, hosted: Boolean(context.shard),
              clients: new Set(), offset: 0, running: false, checkedAt: 0};
            created.presence = presenceFeed(context.library, send);
            created.observer = context.library.observe?.(kind => {
              if (["presence", "access", "resync"].includes(kind)) void created.presence.refresh();
              if (kind !== "notes" && kind !== "presence") void pump(created);
            });
            group = created;
            groups.set(key, group);
          }
          group.clients.add(socket);
          authenticated?.();
          void pump(group);
        } catch (error) {
          if (error instanceof ApiError && error.status === 503) return socket.close(1012, "Reconnect to the library");
          const code = error instanceof ApiError || error instanceof SyntaxError ? 1008 : 1011;
          socket.close(code,
            error instanceof ApiError ? error.message : "Unable to start change feed");
        } finally { finish?.(); }
      });
    });
  });

  const ticker = setInterval(() => {
    const now = performance.now();
    for (const group of groups.values()) {
      const notified = group.observer?.connected();
      group.presence.tick(now, notified);
      if (!group.running && (!notified || group.replaying || now - group.checkedAt >= liveRecheckMs)) {
        void pump(group);
      }
    }
  }, 250);
  const heartbeat = monitorLiveConnections(sockets, socket => send(socket, heartbeatFrame));
  ticker.unref();
  server.on("close", () => { clearInterval(ticker); clearInterval(heartbeat); sockets.close(); });
  return () => { for (const socket of sockets.clients) socket.terminate(); };
}
