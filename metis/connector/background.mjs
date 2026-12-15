import {captureTab} from "./capture-tab.mjs";
import {extension} from "./browser-api.mjs";
import {captureAlarm, deliverCapture, discardCapture, retryCaptures} from "./capture-queue.mjs";

const trustedStorage = extension.storage.local.setAccessLevel?.({accessLevel: "TRUSTED_CONTEXTS"});

function resume() {
  Promise.resolve(trustedStorage).then(() => retryCaptures()).catch(error => console.error("Could not retry queued captures", error));
}
extension.runtime.onStartup.addListener(resume);
extension.runtime.onInstalled.addListener(resume);
extension.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === captureAlarm) resume();
});
extension.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.connection?.newValue) resume();
});
extension.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== extension.runtime.getURL("settings.html")) return;
  let operation;
  if (message.type === "retry-captures") {
    if (typeof message.scope !== "string" || !message.scope) {
      respond({error: "Reopen the connector settings before retrying."});
      return;
    }
    operation = retryCaptures(true, message.scope);
  }
  else if (message.type === "deliver-capture") operation = deliverCapture(message.scope, message.id, {force: true});
  else if (message.type === "discard-capture") operation = discardCapture(message.scope, message.id);
  else return;
  operation.then(result => respond({ok: true, result}), error => respond({error: error.message}));
  return true;
});

const activeTabs = new Set();
extension.action.onClicked.addListener(async tab => {
  if (!tab.id || activeTabs.has(tab.id)) return;
  activeTabs.add(tab.id);
  let badge = "";
  let hint = "Save page to Metis";
  try {
    await trustedStorage;
    const {connection} = await extension.storage.local.get("connection");
    if (!connection) {
      await extension.runtime.openOptionsPage();
      return;
    }
    const result = await captureTab(tab, connection);
    badge = result.blocked ? "!" : result.queued ? "..." : "OK";
    if (result.blocked) hint = "Capture needs attention. Open Metis Connector settings to review it.";
    else if (result.queued) hint = result.pdf === "queued" ? "Reference and PDF queued for Metis" : "Reference queued for Metis";
    else if (result.pdf === "attached") hint = "Reference and PDF saved in Metis";
    else if (result.pdf === "existing") hint = "Reference and PDF are in Metis";
    else if (result.pdf === "unavailable") hint = "Reference is in Metis. Attach a saved PDF in Metis Connector settings.";
    else hint = result.created ? "Reference saved in Metis" : "Reference is already in Metis";
  } catch (error) {
    badge = "!";
    hint = "Metis: " + (error.message || "Capture failed");
  } finally {
    activeTabs.delete(tab.id);
    await extension.action.setBadgeText({tabId: tab.id, text: badge}).catch(() => {});
    await extension.action.setTitle({tabId: tab.id, title: hint}).catch(() => {});
  }
});
