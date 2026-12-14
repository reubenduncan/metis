import {isJSONRPCNotification, isJSONRPCRequest, ResourceNotFoundError, SUBSCRIPTION_ID_META_KEY} from "@modelcontextprotocol/server";
import {serveStdio, StdioServerTransport} from "@modelcontextprotocol/server/stdio";
import {changeResourceUri, openChangeFeed, scopeChangeSubscription} from "./live.mjs";
import {libraryTools} from "./tools.mjs";

export function serveLibraryStdio(request, actor, connection) {
  if (actor.role === "capture") return serveStdio(() => libraryTools(request, actor));

  const uri = changeResourceUri(connection.library);
  const changes = {uri, subscribe: true, cursor: async () => (await request("/changes/head")).cursor};
  const transport = new StdioServerTransport();
  const subscriptions = new Set();
  let legacySubscribed = false, server, dispose, retry, retryMs = 250;
  const wanted = () => legacySubscribed || subscriptions.size > 0;

  function stopFeed() {
    clearTimeout(retry);
    retry = undefined;
    dispose?.();
    dispose = undefined;
  }

  function syncFeed() {
    if (!wanted()) {
      stopFeed();
      retryMs = 250;
      return;
    }
    if (dispose || retry) return;
    const started = performance.now();
    dispose = openChangeFeed(connection, {
      output: process.stdout,
      // The first invalidation also covers writes between acknowledgement
      // and the WebSocket opening, or writes from a transient outage.
      notifyOnReady: true,
      updated: () => void server.server.sendResourceUpdated({uri}).catch(() => handle.close()),
      disconnected(code) {
        stopFeed();
        if (!wanted()) return;
        if (code === 1008) {
          void handle.close();
          return;
        }
        if (performance.now() - started >= 15_000) retryMs = 250;
        retry = setTimeout(() => { retry = undefined; syncFeed(); }, retryMs * (1 + Math.random()));
        retryMs = Math.min(retryMs * 2, 15_000);
        retry.unref();
      }
    });
  }

  const handle = serveStdio(({era}) => {
    server = libraryTools(request, actor, changes);
    if (era === "legacy") {
      const toggle = enabled => message => {
        if (message.params.uri !== uri) throw new ResourceNotFoundError(message.params.uri);
        legacySubscribed = enabled;
        syncFeed();
        return {};
      };
      server.server.setRequestHandler("resources/subscribe", toggle(true));
      server.server.setRequestHandler("resources/unsubscribe", toggle(false));
    }
    return server;
  }, {transport});

  const send = transport.send.bind(transport);
  transport.send = async message => {
    const accepted = message.method === "notifications/subscriptions/acknowledged" &&
      message.params.notifications.resourceSubscriptions?.includes(uri);
    if (!accepted) return send(message);
    const id = message.params._meta[SUBSCRIPTION_ID_META_KEY];
    subscriptions.add(id);
    try { await send(message); }
    catch (error) {
      subscriptions.delete(id);
      syncFeed();
      throw error;
    }
    syncFeed();
  };

  const receive = transport.onmessage;
  transport.onmessage = message => {
    if (isJSONRPCRequest(message)) scopeChangeSubscription(message, connection.library);
    if (isJSONRPCNotification(message) && message.method === "notifications/cancelled" &&
        subscriptions.delete(message.params?.requestId)) syncFeed();
    receive(message);
  };

  const close = transport.onclose;
  transport.onclose = () => {
    legacySubscribed = false;
    subscriptions.clear();
    stopFeed();
    close();
  };
  return handle;
}
