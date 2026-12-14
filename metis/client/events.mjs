import {liveSocket} from "./live-socket.mjs";

export function watchLibrary({base, token, sessionId, receive, ready, connected, denied, presence}) {
  const url = new URL(base + "/events", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let cursor;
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
    disconnected: clearPresence,
    denied() { clearPresence(); denied?.(); },
    handlers: channel => message => {
      if (message.type === "ready") {
        channel.ready();
        const first = cursor === undefined;
        cursor = message.cursor;
        if (first) ready();
        supportsPresence = Boolean(presence && message.presence);
        sentFocus = null;
        announceFocus();
        connected?.();
      } else if (message.type === "changes") {
        receive(message.changes);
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
