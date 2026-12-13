const {contextBridge, ipcRenderer} = require("electron");
contextBridge.exposeInMainWorld("metisDesktop", {
  session: () => ipcRenderer.invoke("metis:session"),
  connectWorkspace: input => ipcRenderer.invoke("metis:connect-workspace", input),
  useLocalWorkspace: () => ipcRenderer.invoke("metis:local-workspace"),
  researchSettings: () => ipcRenderer.invoke("metis:research-settings"),
  saveResearchSettings: input => ipcRenderer.invoke("metis:save-research-settings", input)
});
