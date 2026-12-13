import {app, BrowserWindow, dialog, ipcMain, Menu, safeStorage} from "electron";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {findMysql} from "./mysql-distribution.mjs";
import {startDesktop} from "./runtime.mjs";
import {systemCredentials} from "./system-credentials.mjs";

app.setName("Metis");
if (process.env.METIS_DESKTOP_PROFILE) app.setPath("userData", process.env.METIS_DESKTOP_PROFILE);
let window, runtime, startup, archiveOperation, exiting = false;

function runArchiveOperation(work) {
  if (exiting || archiveOperation) return;
  archiveOperation = work().catch(error => {
    if (!exiting) dialog.showErrorBox("Metis could not complete the library operation", error.message);
  }).finally(() => { archiveOperation = null; });
}

function installMenu() {
  const local = !runtime.session().origin;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{role: "appMenu"}] : []),
    {label: "File", submenu: [
      {id: "backup-library", label: "Back Up Library…", enabled: local, click: () => runArchiveOperation(async () => {
        const {filePaths: [parent]} = await dialog.showOpenDialog(window, {title: "Select a folder for the library backup",
          properties: ["openDirectory", "createDirectory"]});
        if (!parent || exiting) return;
        const directory = join(parent, "Metis library " + new Date().toISOString().replace(/[:.]/g, "-"));
        await runtime.backup(directory);
        if (!exiting) await dialog.showMessageBox(window, {type: "info", message: "Library backup saved", detail: directory});
      })},
      {id: "restore-library", label: "Restore Library…", enabled: local, click: () => runArchiveOperation(async () => {
        const {filePaths: [directory]} = await dialog.showOpenDialog(window, {title: "Select an archive to restore into this empty library",
          properties: ["openDirectory"]});
        if (!directory || exiting) return;
        await runtime.restore(directory);
        if (!exiting) {
          await dialog.showMessageBox(window, {type: "info", message: "Library restored", detail: "Metis will restart and open the restored library."});
          app.relaunch();
          app.quit();
        }
      })},
      {type: "separator"}, {role: process.platform === "darwin" ? "close" : "quit"}
    ]},
    {role: "editMenu"}, {role: "viewMenu"}, {role: "windowMenu"}
  ]));
}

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
  function verifyFrame(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== runtime.url + "/") throw new Error("Unknown desktop frame");
  }
  ipcMain.handle("metis:session", event => {
    verifyFrame(event);
    return runtime.session();
  });
  ipcMain.handle("metis:connect-workspace", async (event, input) => {
    verifyFrame(event);
    if (exiting || archiveOperation) throw new Error("Finish the current library operation first");
    const result = await runtime.connectWorkspace(input);
    installMenu();
    return result;
  });
  ipcMain.handle("metis:local-workspace", async event => {
    verifyFrame(event);
    if (exiting || archiveOperation) throw new Error("Finish the current library operation first");
    await runtime.useLocalWorkspace();
    installMenu();
  });
  ipcMain.handle("metis:research-settings", event => {
    verifyFrame(event);
    return runtime.researchSettings();
  });
  ipcMain.handle("metis:save-research-settings", (event, input) => {
    verifyFrame(event);
    if (exiting || archiveOperation) throw new Error("Finish the current library operation first");
    return runtime.saveResearchSettings(input);
  });
  await window.loadURL(runtime.url);
  installMenu();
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
    Promise.resolve(startup).catch(() => {}).then(() => archiveOperation).then(() => runtime?.close()).then(() => app.exit(0),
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
