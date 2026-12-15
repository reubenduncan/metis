import {changePages, validChangeCursor} from "./change-pages.mjs";
import {liveSocket} from "./live-socket.mjs";

export function watchLibrary({base, token, sessionId, after, read, receive, ready, connected, disconnected, denied, restartReplay, presence}) {
  const url = new URL(base + "/events", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let cursor = after, started = false;
  let focused = null, sentFocus, supportsPresence = false;
  let http, fallbackTimer, online = false, closed = false;

  function activate() {
    if (!started) { started = true; ready(); }
    if (!online) { online = true; connected?.(); }
  }
  function disconnectedFeed() {
    if (!online) return;
    online = false;
    disconnected?.();
  }
  function rewind() {
    restartReplay?.(cursor);
    cursor = "0";
  }
  function stopHttp() {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    http?.abort();
    http = undefined;
  }
  function close() {
    closed = true;
    stopHttp();
    document.removeEventListener("visibilitychange", announceFocus);
    stream.close();
    clearPresence();
  }
  function accessEnded() {
    close();
    denied?.();
  }
  function scheduleHttp() {
    if (closed || http || fallbackTimer !== undefined) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      const controller = http = new AbortController();
      void followHttp(controller.signal).finally(() => {
        if (http !== controller) return;
        http = undefined;
        disconnectedFeed();
      });
    }, 1000 + Math.random() * 1000);
  }

  async function followHttp(signal) {
    while (!signal.aborted) {
      let firstRead = true;
      const get = (path, attempt) => read(path, attempt).then(result => { firstRead = false; return result; });
      try {
        for await (const page of changePages({after: cursor, signal, retrying: disconnectedFeed,
          readHead: attempt => get("/changes/head", attempt),
          read(after, wait, attempt) {
            const query = new URLSearchParams({after});
            if (!firstRead) query.set("wait", String(wait));
            return get("/changes?" + query, attempt);
          }})) {
          if (signal.aborted) return;
          activate();
          if (page.changes.length) receive(page.changes, page.after, page.cursor);
          cursor = page.cursor;
        }
        return;
      } catch (error) {
        if (signal.aborted) return;
        if (error.status === 409 && validChangeCursor(error.details?.cursor) && validChangeCursor(cursor) &&
            BigInt(cursor) > BigInt(error.details.cursor)) {
          rewind();
          continue;
        }
        if ([401, 403].includes(error.status)) accessEnded();
        return;
      }
    }
  }

  function currentView() { return document.visibilityState === "visible" ? focused : null; }
  function announceFocus() {
    const item = currentView();
    if (!item) presence?.(null);
    if (!supportsPresence || sentFocus === item) return;
    if (stream.send({type: "focus", item})) sentFocus = item;
  }
  if (presence) document.addEventListener("visibilitychange", announceFocus);
  function clearPresence() {
    supportsPresence = false;
    presence?.(null);
  }

  const stream = liveSocket({url, initialRetryMs: 250,
    authenticate: () => ({token, sessionId, after: cursor, ...(presence && {presence: true})}),
    disconnected(code, reason) {
      clearPresence();
      if (!http) {
        disconnectedFeed();
        if (code === 1012 && reason === "Change cursor is ahead of this library") rewind();
      }
      scheduleHttp();
    },
    denied: accessEnded,
    handlers: channel => {
      let accepted = false, overlap = false;
      return message => {
        if (message.type === "ready") {
          if (!validChangeCursor(message.cursor) || (cursor !== undefined && BigInt(message.cursor) > BigInt(cursor))) {
            return channel.reconnect();
          }
          overlap = cursor !== undefined && BigInt(message.cursor) < BigInt(cursor);
          cursor ??= message.cursor;
          accepted = true;
          channel.ready();
          stopHttp();
          activate();
          supportsPresence = Boolean(presence && message.presence);
          sentFocus = null;
          announceFocus();
        } else if (message.type === "changes") {
          if (!accepted || !Array.isArray(message.changes) || !validChangeCursor(message.cursor)) return channel.reconnect();
          let changes = message.changes;
          if (overlap) {
            // The HTTP wait may have delivered these receipts during socket authentication.
            if (BigInt(message.cursor) <= BigInt(cursor)) return;
            const next = String(BigInt(cursor) + 1n);
            const index = changes.findIndex(change => change.cursor === next);
            if (index < 0) return channel.reconnect();
            changes = changes.slice(index);
            overlap = false;
          }
          receive(changes, cursor, message.cursor);
          cursor = message.cursor;
        } else if (message.type === "presence" && message.item === currentView()) {
          presence?.(message);
        }
      };
    }
  });
  scheduleHttp();

  return {
    focus(item) {
      if (item === focused) return;
      focused = item;
      presence?.(null);
      announceFocus();
    },
    close
  };
}
