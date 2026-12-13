import {captureTab} from "./capture-tab.mjs";
import {extension} from "./browser-api.mjs";

const trustedStorage = extension.storage.local.setAccessLevel?.({accessLevel: "TRUSTED_CONTEXTS"});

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
    badge = "OK";
    if (result.pdf === "attached") hint = "Reference and PDF saved in Metis";
    else if (result.pdf === "existing") hint = "Reference and PDF are in Metis";
    else if (result.pdf === "unavailable") hint = "Reference is in Metis. The publisher PDF could not be attached.";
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
