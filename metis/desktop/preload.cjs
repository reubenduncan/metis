const {contextBridge, ipcRenderer} = require("electron");
contextBridge.exposeInMainWorld("metisDesktop", {session: () => ipcRenderer.invoke("metis:session")});
