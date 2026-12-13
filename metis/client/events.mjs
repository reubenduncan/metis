export function watchLibrary({base, token, sessionId, receive, ready, connected, denied, presence}) {
  const url = new URL(base + "/events", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let socket, timer, cursor, stopped = false, retry = 250;
  let focused = null, sentFocus, supportsPresence = false;

  function currentView() { return document.visibilityState === "visible" ? focused : null; }
  function announceFocus() {
    const item = currentView();
    if (!item) presence?.(null);
    if (!supportsPresence || socket?.readyState !== WebSocket.OPEN || sentFocus === item) return;
    sentFocus = item;
    socket.send(JSON.stringify({type: "focus", item}));
  }
  if (presence) document.addEventListener("visibilitychange", announceFocus);

  function connect() {
    if (stopped) return;
    socket = new WebSocket(url);
    socket.onopen = () => socket.send(JSON.stringify({type: "auth", token, sessionId, after: cursor, ...(presence && {presence: true})}));
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.type === "ready") {
        retry = 250;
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
    };
    socket.onclose = event => {
      supportsPresence = false;
      presence?.(null);
      if (stopped) return;
      if (event.code === 1008) { denied?.(); return; }
      timer = setTimeout(connect, retry + Math.random() * (retry / 4));
      retry = Math.min(retry * 2, 5000);
    };
  }

  connect();
  return {
    focus(item) {
      if (item === focused) return;
      focused = item;
      presence?.(null);
      announceFocus();
    },
    close() {
      stopped = true;
      document.removeEventListener("visibilitychange", announceFocus);
      clearTimeout(timer);
      if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
      else socket?.close();
    }
  };
}
