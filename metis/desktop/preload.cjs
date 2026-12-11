const {contextBridge, ipcRenderer} = require("electron");
contextBridge.exposeInMainWorld("metisDesktop", {
  session: () => ipcRenderer.invoke("metis:session"),
  connectWorkspace: input => ipcRenderer.invoke("metis:connect-workspace", input),
  useLocalWorkspace: () => ipcRenderer.invoke("metis:local-workspace")
});
