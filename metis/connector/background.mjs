import {captureTab} from "./capture-tab.mjs";

const trustedStorage = chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});

const activeTabs = new Set();
chrome.action.onClicked.addListener(async tab => {
  if (!tab.id || activeTabs.has(tab.id)) return;
  activeTabs.add(tab.id);
  let badge = "";
  let hint = "Save page to Metis";
  try {
    await trustedStorage;
    const {connection} = await chrome.storage.local.get("connection");
    if (!connection) {
      await chrome.runtime.openOptionsPage();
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
    await chrome.action.setBadgeText({tabId: tab.id, text: badge}).catch(() => {});
    await chrome.action.setTitle({tabId: tab.id, title: hint}).catch(() => {});
  }
});
