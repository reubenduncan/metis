import {liveSocket} from "./live-socket.mjs";

export function watchLibrary({base, token, sessionId, after, receive, ready, connected, disconnected, denied, restartReplay, presence}) {
  const url = new URL(base + "/events", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let cursor = after, started = false;
  let focused = null, sentFocus, supportsPresence = false;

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
      disconnected?.();
      if (code === 1012 && reason === "Change cursor is ahead of this library") {
        restartReplay?.(cursor);
        cursor = "0";
      }
    },
    denied() { clearPresence(); denied?.(); },
    handlers: channel => message => {
      if (message.type === "ready") {
        channel.ready();
        cursor = message.cursor;
        if (!started) {
          started = true;
          ready();
        }
        supportsPresence = Boolean(presence && message.presence);
        sentFocus = null;
        announceFocus();
        connected?.();
      } else if (message.type === "changes") {
        receive(message.changes, cursor, message.cursor);
        cursor = message.cursor;
      } else if (message.type === "presence" && message.item === currentView()) {
        presence?.(message);
      }
    }
  });

  return {
    focus(item) {
      if (item === focused) return;
      focused = item;
      presence?.(null);
      announceFocus();
    },
    close() {
      document.removeEventListener("visibilitychange", announceFocus);
      stream.close();
      clearPresence();
    }
  };
}
