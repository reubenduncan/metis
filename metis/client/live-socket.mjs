const initialTimeout = 20_000;
const stableConnectionMs = 15_000;
const maximumRetryMs = 15_000;

export function liveSocket({url, initialRetryMs, authenticate, handlers, disconnected, denied}) {
  const initialWindow = initialRetryMs * 3;
  let active, retryTimer, retryWindow = initialWindow, stopped = false;

  function cancelRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  function dispose(peer) {
    active = undefined;
    clearTimeout(peer.guard);
    const {socket} = peer;
    socket.onopen = socket.onmessage = socket.onclose = null;
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }
  function close() {
    stopped = true;
    cancelRetry();
    window.removeEventListener("online", resume);
    if (active) dispose(active);
  }
  function schedule(closeCode) {
    if (stopped || active || retryTimer !== undefined) return;
    const floor = closeCode === 1013 ? Math.max(1000, initialRetryMs) : initialRetryMs;
    const ceiling = Math.max(retryWindow, floor * 2);
    retryTimer = setTimeout(connect, floor + Math.random() * (ceiling - floor));
    retryWindow = Math.min(ceiling * 2, maximumRetryMs);
  }
  function resume() {
    if (active) return;
    cancelRetry();
    retryWindow = initialWindow;
    schedule();
  }
  function connect() {
    retryTimer = undefined;
    if (stopped) return;
    const socket = new WebSocket(url);
    const peer = active = {socket};
    let readyAt, silenceMs, lastFrame;
    function lost(code, reason) {
      if (active !== peer) return;
      dispose(peer);
      if (code === 1008) {
        close();
        denied?.();
        return;
      }
      if (readyAt !== undefined && performance.now() - readyAt >= stableConnectionMs) retryWindow = initialWindow;
      disconnected?.(code, reason);
      schedule(code);
    }
    function checkSilence() {
      const remaining = silenceMs - (performance.now() - lastFrame);
      if (remaining <= 0) lost();
      else peer.guard = setTimeout(checkSilence, remaining);
    }
    const receive = handlers({
      ready() {
        if (readyAt !== undefined) return;
        readyAt = performance.now();
        clearTimeout(peer.guard);
        if (silenceMs) checkSilence();
      },
      reconnect: () => lost()
    });
    peer.guard = setTimeout(lost, initialTimeout);
    socket.onopen = () => socket.send(JSON.stringify({type: "auth", ...authenticate(), heartbeat: true}));
    socket.onclose = event => lost(event.code, event.reason);
    socket.onmessage = event => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { lost(); return; }
      if (!frame || typeof frame.type !== "string") { lost(); return; }
      lastFrame = performance.now();
      if (frame.type === "heartbeat") {
        const {intervalMs} = frame;
        if (!silenceMs && Number.isSafeInteger(intervalMs) && intervalMs >= 1000 && intervalMs <= 60_000) {
          silenceMs = 2 * intervalMs + 5000;
          if (readyAt !== undefined) checkSilence();
        }
      } else receive(frame);
    };
  }
  window.addEventListener("online", resume);
  connect();
  return {close, send(frame) {
    if (active?.socket.readyState !== WebSocket.OPEN) return false;
    active.socket.send(JSON.stringify(frame));
    return true;
  }};
}
