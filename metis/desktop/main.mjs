import {app, BrowserWindow, dialog, ipcMain, safeStorage} from "electron";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {findMysql} from "./mysql-distribution.mjs";
import {startDesktop} from "./runtime.mjs";
import {systemCredentials} from "./system-credentials.mjs";

app.setName("Metis");
if (process.env.METIS_DESKTOP_PROFILE) app.setPath("userData", process.env.METIS_DESKTOP_PROFILE);
let window, runtime, startup, exiting = false;

async function openWindow() {
  const executable = process.platform === "win32" ? "mysqld.exe" : "mysqld";
  const base = process.env.METIS_MYSQL_HOME || (app.isPackaged ? join(process.resourcesPath, "mysql") : undefined);
  const distribution = base ? await findMysql(base) : {};
  const binary = process.env.METIS_MYSQLD || distribution.binary || executable;
  runtime = await startDesktop({profile: app.getPath("userData"), binary, basedir: base,
    messages: process.env.METIS_MYSQL_MESSAGES || distribution.messages, credentialStore: systemCredentials(safeStorage)});
  if (exiting) return;
  window = new BrowserWindow({width: 1200, height: 820, minWidth: 600, show: false,
    webPreferences: {preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false}});
  window.webContents.setWindowOpenHandler(() => ({action: "deny"}));
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== runtime.url + "/") event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ipcMain.handle("metis:session", event => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== runtime.url + "/") throw new Error("Unknown desktop frame");
    return {library: runtime.library, token: runtime.token};
  });
  await window.loadURL(runtime.url);
  window.show();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (window && !window.isDestroyed()) { window.restore(); window.focus(); } });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", event => {
    if (exiting) return;
    event.preventDefault();
    exiting = true;
    Promise.resolve(startup).catch(() => {}).then(() => runtime?.close()).then(() => app.exit(0),
      error => { console.error(error.message); app.exit(1); });
  });
  app.whenReady().then(() => {
    startup = openWindow();
    startup.catch(error => {
      dialog.showErrorBox("Metis could not open the library", error.message);
      app.quit();
    });
  });
}
