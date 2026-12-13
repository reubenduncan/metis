import {destination, request} from "./connection.mjs";
import {extension} from "./browser-api.mjs";

const el = id => document.getElementById(id);
const status = el("status");
const form = document.querySelector("form");
let {connection} = await extension.storage.local.get("connection");
function hostPermission(config) {
  const url = config && new URL(config.origin);
  return url?.protocol === "https:" ? "https://" + url.hostname + "/*" : null;
}
if (connection) {
  el("origin").value = connection.origin;
  el("library").value = connection.library;
  el("disconnect").hidden = false;
  status.textContent = "Connected. Use the toolbar button on a web page to capture it.";
}

form.onsubmit = async event => {
  event.preventDefault();
  const submit = form.querySelector("button");
  submit.disabled = true;
  let proposedHost;
  try {
    const config = destination({origin: el("origin").value, library: el("library").value, token: el("token").value});
    proposedHost = hostPermission(config);
    if (proposedHost && !await extension.permissions.request({origins: [proposedHost]})) {
      throw new Error("Browser permission for the selected origin was declined.");
    }
    const actor = await request(config, "/session");
    if (actor.role !== "capture") throw new Error("Use a Browser capture credential from Team access.");
    config.zoteroTranslation = actor.zoteroTranslation === true;
    await extension.storage.local.set({connection: config});
    const oldHost = hostPermission(connection);
    connection = config;
    if (oldHost && oldHost !== proposedHost) await extension.permissions.remove({origins: [oldHost]});
    el("token").value = "";
    el("disconnect").hidden = false;
    status.textContent = "Connected. Use the toolbar button on a web page to capture it.";
  } catch (error) {
    if (proposedHost && proposedHost !== hostPermission(connection)) {
      await extension.permissions.remove({origins: [proposedHost]}).catch(() => {});
    }
    status.textContent = error.message;
  }
  finally { submit.disabled = false; }
};
el("disconnect").onclick = async () => {
  await extension.storage.local.remove("connection");
  const oldHost = hostPermission(connection);
  if (oldHost) await extension.permissions.remove({origins: [oldHost]});
  connection = null;
  el("token").value = "";
  el("disconnect").hidden = true;
  status.textContent = "Disconnected";
};
