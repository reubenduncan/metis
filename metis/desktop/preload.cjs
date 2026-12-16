const {contextBridge, ipcRenderer} = require("electron");
contextBridge.exposeInMainWorld("metisDesktop", {
  session: () => ipcRenderer.invoke("metis:session"),
  takeReferenceLink: () => ipcRenderer.invoke("metis:take-reference-link"),
  onReferenceLink: callback => { ipcRenderer.on("metis:reference-link", () => callback()); },
  connectWorkspace: input => ipcRenderer.invoke("metis:connect-workspace", input),
  connectInstitution: input => ipcRenderer.invoke("metis:institutional-workspace", input),
  cancelInstitution: () => ipcRenderer.invoke("metis:cancel-institutional-workspace"),
  useLocalWorkspace: () => ipcRenderer.invoke("metis:local-workspace"),
  researchSettings: () => ipcRenderer.invoke("metis:research-settings"),
  saveResearchSettings: input => ipcRenderer.invoke("metis:save-research-settings", input),
  onZoteroMenu: callback => { ipcRenderer.on("metis:open-zotero-import", () => callback()); },
  onZoteroProgress: callback => { ipcRenderer.on("metis:zotero-progress", (_event, scanned) => callback(scanned)); },
  selectZoteroSource: () => ipcRenderer.invoke("metis:select-zotero-source"),
  selectZoteroFolder: () => ipcRenderer.invoke("metis:select-zotero-folder"),
  importZotero: options => ipcRenderer.invoke("metis:import-zotero", options),
  cancelZotero: () => ipcRenderer.invoke("metis:cancel-zotero")
});
