import {randomUUID} from "node:crypto";
import {maxVisibleViewers, presenceRenewMs} from "./presence.mjs";
import {liveRecheckMs} from "./notifications.mjs";
import {memberAccessKey} from "./members.mjs";

export function presenceFeed(library, send) {
  const store = library.presence;
  const sessions = new Map();
  let reading = false, rerun = false, checkedAt = 0, nextRenewal = 0;

  async function refresh(knownActive) {
    if (reading) { rerun = true; return; }
    const watchers = [...sessions].filter(([, state]) => state.item && state.item === state.desired);
    if (!watchers.length) return;
    reading = true;
    checkedAt = performance.now();
    try {
      const items = new Set(watchers.map(([, state]) => state.item));
      const actors = watchers.map(([socket]) => socket.actor).filter(actor => actor.role !== "owner");
      const [visible, active] = await Promise.all([store.list([...items]), knownActive ?? library.members.active(actors)]);
      for (const [socket, state] of watchers) {
        if (!sessions.has(socket) || !state.item || state.item !== state.desired || !items.has(state.item) ||
            (socket.actor.role !== "owner" && !active.has(memberAccessKey(socket.actor)))) continue;
        const others = (visible.get(state.item) ?? []).filter(viewer => viewer.id !== socket.actor.id);
        const frame = {type: "presence", item: state.item, viewers: others.slice(0, maxVisibleViewers),
          more: others.length > maxVisibleViewers};
        const signature = JSON.stringify(frame);
        if (signature !== state.signature && send(socket, frame)) state.signature = signature;
      }
    } catch {
      // The next presence check can recover independently of the change feed.
    } finally {
      reading = false;
      if (rerun) {
        rerun = false;
        setImmediate(() => void refresh());
      }
    }
  }

  function release(socket, state) {
    void store.set(state.session, null, socket.actor).then(() => refresh()).catch(() => {});
  }

  function queue(socket, state, delay = 75) {
    if (state.writing || state.closed) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => void write(socket, state), delay);
  }

  async function write(socket, state) {
    state.writing = true;
    const requested = state.desired;
    let retry = false;
    try {
      state.item = await store.set(state.session, requested, socket.actor);
      state.signature = null;
      if (!state.closed) void refresh();
    } catch {
      retry = true;
    } finally {
      state.writing = false;
      if (state.closed) release(socket, state);
      else if (retry || requested !== state.desired) queue(socket, state, retry ? 1000 : 75);
      else if (!state.item) sessions.delete(socket);
    }
  }

  return {
    focus(socket, item) {
      let state = sessions.get(socket);
      if (!state) {
        if (!item) return;
        state = {session: randomUUID(), item: null, desired: null};
        sessions.set(socket, state);
      }
      if (state.desired === item) return;
      state.desired = item;
      queue(socket, state);
    },
    close(socket) {
      const state = sessions.get(socket);
      if (!state) return;
      sessions.delete(socket);
      state.closed = true;
      clearTimeout(state.timer);
      if (!state.writing) release(socket, state);
    },
    refresh,
    tick(now, notified) {
      if (!sessions.size) return;
      if (notified && now - checkedAt >= liveRecheckMs) void refresh();
      if (now < nextRenewal) return;
      nextRenewal = now + presenceRenewMs;
      const leased = [...sessions].filter(([socket, state]) => socket.alive && state.item).map(([, state]) => state.session);
      void store.renew(leased).catch(() => {});
      void store.prune().catch(() => {});
    }
  };
}
