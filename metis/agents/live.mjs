import {InMemoryServerEventBus} from "@modelcontextprotocol/server";
import {WebSocket} from "ws";

export function changeResourceUri(library) {
  return "metis://libraries/" + library + "/changes";
}

export function changeSubscriptionBus({backend, library, token}, after, response, unavailable) {
  const url = new URL("/v1/libraries/" + library + "/events", backend);
  url.protocol = "ws:";
  const event = {kind: "resource_updated", uri: changeResourceUri(library)};
  const bus = new InMemoryServerEventBus();

  return {
    publish: change => bus.publish(change),
    subscribe(listener) {
      const unsubscribe = bus.subscribe(listener);
      const socket = new WebSocket(url, {handshakeTimeout: 5000, followRedirects: false});
      let pending = false, delivery, watchdog;
      function flush() {
        delivery = undefined;
        if (response.writableNeedDrain) {
          response.once("drain", flush);
          return;
        }
        pending = false;
        bus.publish(event);
      }
      function monitor(delay) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => socket.terminate(), delay);
        watchdog.unref();
      }
      monitor(10_000);
      socket.on("open", () => socket.send(JSON.stringify({type: "auth", token, after, heartbeat: true})));
      socket.on("message", data => {
        let message;
        try { message = JSON.parse(data.toString()); }
        catch { socket.terminate(); return; }
        monitor(35_000);
        if (message?.type !== "changes" || pending) return;
        pending = true;
        // One notification is enough to catch up to the latest durable cursor.
        delivery = setTimeout(flush, 100);
        delivery.unref();
      });
      socket.on("error", () => socket.terminate());
      socket.once("close", unavailable);
      return () => {
        unsubscribe();
        socket.removeListener("close", unavailable);
        socket.terminate();
        clearTimeout(delivery);
        clearTimeout(watchdog);
        response.removeListener("drain", flush);
      };
    }
  };
}
