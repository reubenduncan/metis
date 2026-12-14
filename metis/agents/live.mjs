import {InMemoryServerEventBus} from "@modelcontextprotocol/server";
import {WebSocket} from "ws";

export function changeResourceUri(library) {
  return "metis://libraries/" + library + "/changes";
}

export function scopeChangeSubscription(message, library) {
  const filter = message.method === "subscriptions/listen" && message.params?.notifications;
  const requested = filter?.resourceSubscriptions;
  if (!Array.isArray(requested) || !requested.every(uri => typeof uri === "string")) return false;
  const uri = changeResourceUri(library);
  filter.resourceSubscriptions = requested.includes(uri) ? [uri] : [];
  return filter.resourceSubscriptions.length > 0;
}

function coalesceUpdates(output, updated) {
  let pending = false, stopped = false, delivery;
  function flush() {
    if (stopped) return;
    delivery = undefined;
    if (output.writableNeedDrain) {
      output.once("drain", flush);
      return;
    }
    pending = false;
    updated();
  }
  return {
    push() {
      if (pending || stopped) return;
      pending = true;
      // One notification is enough to catch up to the latest durable cursor.
      delivery = setTimeout(flush, 100);
      delivery.unref();
    },
    close() {
      stopped = true;
      clearTimeout(delivery);
      output.removeListener("drain", flush);
    }
  };
}

export function openChangeFeed({origin, library, token}, {after, output, notifyOnReady, updated, disconnected}) {
  const url = new URL("/v1/libraries/" + library + "/events", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, {handshakeTimeout: 5000, followRedirects: false});
  const delivery = coalesceUpdates(output, updated);
  let stopped = false, watchdog;
  function monitor(delay) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => socket.terminate(), delay);
    watchdog.unref();
  }
  monitor(10_000);
  socket.on("open", () => socket.send(JSON.stringify({type: "auth", token, after, heartbeat: true})));
  socket.on("message", data => {
    if (stopped) return;
    let message;
    try { message = JSON.parse(data.toString()); }
    catch { socket.terminate(); return; }
    monitor(35_000);
    if (message?.type === "changes" || (notifyOnReady && message?.type === "ready")) delivery.push();
  });
  socket.on("error", () => socket.terminate());
  socket.once("close", disconnected);
  return () => {
    stopped = true;
    socket.removeListener("close", disconnected);
    socket.terminate();
    delivery.close();
    clearTimeout(watchdog);
  };
}

export function changeSubscriptionBus(library, response, subscribe, unavailable) {
  const event = {kind: "resource_updated", uri: changeResourceUri(library)};
  const bus = new InMemoryServerEventBus();
  return {
    publish: change => bus.publish(change),
    subscribe(listener) {
      const unsubscribe = bus.subscribe(listener);
      const delivery = coalesceUpdates(response, () => bus.publish(event));
      const dispose = subscribe({updated: delivery.push, close: unavailable});
      return () => { unsubscribe(); delivery.close(); dispose(); };
    }
  };
}
