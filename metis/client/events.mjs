export function watchLibrary({base, token, receive, ready, connected}) {
  const url = new URL(base + "/events", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let socket, timer, cursor, stopped = false, retry = 250;

  function connect() {
    if (stopped) return;
    socket = new WebSocket(url);
    socket.onopen = () => socket.send(JSON.stringify({type: "auth", token, after: cursor}));
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.type === "ready") {
        retry = 250;
        const first = cursor === undefined;
        cursor = message.cursor;
        if (first) ready();
        connected?.();
      } else if (message.type === "changes") {
        receive(message.changes);
        cursor = message.cursor;
      }
    };
    socket.onclose = event => {
      if (stopped || event.code === 1008) return;
      timer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, 5000);
    };
  }

  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
    else socket?.close();
  };
}
