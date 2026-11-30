import {pageReference} from "./extract.mjs";
import {destination, request} from "./connection.mjs";

export async function captureTab(tab, config) {
  if (!tab?.id || !/^https?:\/\//.test(tab.url ?? "")) throw new Error("Open a web page to save a reference.");
  const [{result}] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: pageReference});
  if (!result?.title) throw new Error("No reference metadata was found.");
  return request(destination(config), "/capture", {method: "POST",
    headers: {"content-type": "application/json", "idempotency-key": crypto.randomUUID()},
    body: JSON.stringify(result)});
}
