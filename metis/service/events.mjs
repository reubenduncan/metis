import {WebSocket, WebSocketServer} from "ws";
import {ApiError, uuid} from "./errors.mjs";
import {changePageSize, parseCursor} from "./changes.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {presenceFeed} from "./presence-feed.mjs";
import {authenticateSocket, socketCredential} from "./context.mjs";
import {memberAccessKey} from "./members.mjs";
import {heartbeatFrame, monitorLiveConnections} from "./live-heartbeat.mjs";

const retryChangeFeed = () => new ApiError(503, "The change feed is temporarily unavailable", {retryAfter: 1});

export function serveEvents(server, resolveLibrary, identity, metrics, live, upgradeHeaders) {
  const sockets = new WebSocketServer({noServer: true, maxPayload: 8192, perMessageDeflate: false});
  sockets.on("headers", headers => headers.push(...upgradeHeaders));
  const groups = new Map();

  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 1_000_000) {
      socket.close(1013, "Reconnect from the last cursor");
      return false;
    }
    socket.send(typeof message === "string" ? message : JSON.stringify(message));
    return true;
  }

  async function sendChanges(group, ranges) {
    // Walk cursors in order so each validated page can serve every covered cursor.
    // Rotate the starting point when replay requires more than eight SQL reads.
    const cursors = [...ranges.keys()].map(after => ({after, offset: BigInt(after)}))
      .sort((first, second) => Number(first.offset - second.offset));
    const start = group.offset % (cursors.length || 1);
    let page, visited = 0, queries = 0;
    group.replaying = false;
    for (; visited < cursors.length; visited++) {
      const {after, offset} = cursors[(start + visited) % cursors.length];
      if (!page || offset < page.start || offset >= page.end) {
        if (queries === 8) break;
        queries++;
        page = undefined;
        let events;
        try { events = await group.library.changes(after); }
        catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
          const {sockets, waiters} = ranges.get(after);
          for (const socket of sockets) socket.close(1012, "Change replay is temporarily unavailable");
          for (const waiter of waiters) waiter.reject(error);
          continue;
        }
        if (!events.length) continue;
        if (events.length === changePageSize) group.replaying = true;
        const cursor = events.at(-1).cursor;
        page = {start: offset, end: BigInt(cursor), cursor, events};
      }
      const {cursor, events} = page;
      const first = Number(offset - page.start);
      const changes = first ? events.slice(first) : events;
      const {sockets, waiters} = ranges.get(after);
      for (const waiter of waiters) waiter.resolve(changes);
      if (sockets.length) {
        const frame = JSON.stringify({type: "changes", cursor, changes});
        for (const socket of sockets) {
          if (send(socket, frame)) socket.cursor = cursor;
        }
      }
    }
    const pending = visited < cursors.length;
    group.offset = pending ? (start + visited) % cursors.length : 0;
    group.replaying ||= pending;
  }

  async function notifyListeners(group, listeners, active) {
    if (!listeners.length) return;
    const current = [];
    for (const listener of listeners) {
      if (!group.listeners.has(listener)) continue;
      if (listener.actor.role !== "owner" && !active.has(memberAccessKey(listener.actor))) {
        listener.close();
      } else current.push(listener);
    }
    if (!current.length) return;
    const head = await group.library.changeCursor();
    for (const listener of current) {
      if (listener.cursor !== head && group.listeners.has(listener)) {
        listener.cursor = head;
        listener.updated();
      }
    }
  }

  async function pump(group) {
    if (!group.clients.size && !group.listeners.size && !group.waiters.size) return;
    if (group.running) {
      group.pending = true;
      return;
    }
    group.running = true;
    group.checkedAt = performance.now();
    try {
      const clients = [...group.clients];
      const listeners = [...group.listeners];
      const waiters = [...group.waiters];
      if (group.hosted && !await group.library.writable()) {
        for (const socket of clients) socket.close(1012, "Reconnect to the library");
        for (const listener of listeners) listener.close();
        for (const waiter of waiters) waiter.reject(retryChangeFeed());
        return;
      }
      const nonOwners = [...clients, ...listeners, ...waiters].filter(({actor}) => actor.role !== "owner");
      const active = await group.library.members.active(nonOwners.map(({actor}) => actor));
      if (!group.observer?.connected()) void group.presence.refresh(active);
      const ranges = new Map();
      function addRange(cursor, recipient, kind) {
        if (!ranges.has(cursor)) ranges.set(cursor, {sockets: [], waiters: []});
        ranges.get(cursor)[kind].push(recipient);
      }
      for (const socket of clients) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (socket.actor.role !== "owner" && !active.has(memberAccessKey(socket.actor))) {
          socket.close(1008, "Library access has ended");
          continue;
        }
        addRange(socket.cursor, socket, "sockets");
      }
      for (const waiter of waiters) {
        if (!group.waiters.has(waiter)) continue;
        if (waiter.actor.role !== "owner" && !active.has(memberAccessKey(waiter.actor))) {
          waiter.reject(new ApiError(401, "Library access has ended"));
        } else addRange(waiter.cursor, waiter, "waiters");
      }
      const outcomes = await Promise.allSettled([sendChanges(group, ranges), notifyListeners(group, listeners, active)]);
      const failed = outcomes.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    } catch {
      for (const socket of group.clients) socket.close(1011, "Change feed is unavailable");
      for (const listener of group.listeners) listener.close();
      for (const waiter of group.waiters) waiter.reject(retryChangeFeed());
    } finally {
      group.running = false;
      if (group.pending) {
        group.pending = false;
        setImmediate(() => void pump(group));
      }
    }
  }

  function groupFor(context, libraryId) {
    const key = (context.shard ?? "") + "/" + libraryId;
    const existing = groups.get(key);
    if (existing) return existing;
    const group = {key, library: context.library, hosted: Boolean(context.shard), clients: new Set(),
      listeners: new Set(), waiters: new Set(), offset: 0, running: false, checkedAt: 0};
    group.presence = presenceFeed(context.library, send);
    group.observer = context.library.observe?.(kind => {
      if (["presence", "access", "resync"].includes(kind)) void group.presence.refresh();
      if (kind !== "notes" && kind !== "presence") void pump(group);
    });
    groups.set(key, group);
    return group;
  }

  function closeIdle(group) {
    if (group.clients.size || group.listeners.size || group.waiters.size) return;
    group.observer?.close();
    groups.delete(group.key);
  }

  function subscribe(context, libraryId, actor, cursor, {updated, close}) {
    const group = groupFor(context, libraryId);
    const listener = {actor, cursor, updated, close};
    group.listeners.add(listener);
    queueMicrotask(() => void pump(group));
    return () => { if (group.listeners.delete(listener)) closeIdle(group); };
  }

  async function wait(context, libraryId, actor, after, response, seconds) {
    if (response.destroyed) return [];
    const cursor = String(parseCursor(after));
    const group = groupFor(context, libraryId);
    const {promise, resolve, reject} = Promise.withResolvers();
    const waiter = {cursor, actor, resolve, reject};
    const finish = () => resolve([]);
    group.waiters.add(waiter);
    response.once("close", finish);
    const timer = setTimeout(finish, seconds * 1000);
    // Read after registering so a commit since the HTTP request's first
    // lookup is delivered even if its notification arrived before the wait.
    queueMicrotask(() => void pump(group));
    try { return await promise; }
    finally {
      clearTimeout(timer);
      response.off("close", finish);
      group.waiters.delete(waiter);
      closeIdle(group);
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
      let group, authenticating = false;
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
        if (group?.clients.delete(socket)) closeIdle(group);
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
          const cursor = parseCursor(after);
          if (cursor > parseCursor(head)) return socket.close(1012, "Change cursor is ahead of this library");
          if (socket.readyState !== WebSocket.OPEN) return;
          if (slot && !slot.accept(libraryId)) return socket.close(1013, "Library live connections are busy");
          const presence = message.presence === true;
          if (!send(socket, {type: "ready", cursor: after, ...(presence && {presence: true})})) return;

          clearTimeout(timeout);
          socket.actor = actor;
          socket.presence = presence;
          socket.acceptsHeartbeat = message.heartbeat === true;
          if (socket.acceptsHeartbeat) send(socket, heartbeatFrame);
          socket.cursor = String(cursor);
          group = groupFor(context, libraryId);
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
  return {subscribe, wait, disconnect() {
    for (const socket of sockets.clients) socket.close(1012, "Reconnect to the library");
    for (const group of groups.values()) for (const waiter of group.waiters) waiter.reject(retryChangeFeed());
  }};
}
