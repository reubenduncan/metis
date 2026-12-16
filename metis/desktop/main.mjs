import {app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell} from "electron";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {findMysql} from "./mysql-distribution.mjs";
import {signInWithInstitution} from "./institutional-sign-in.mjs";
import {startDesktop} from "./runtime.mjs";
import {systemCredentials} from "./system-credentials.mjs";
import {readDesktopReferenceLink} from "../client/reference-links.mjs";

app.setName("Metis");
if (process.env.METIS_DESKTOP_PROFILE) app.setPath("userData", process.env.METIS_DESKTOP_PROFILE);
let window, runtime, startup, archiveOperation, institutionalSignIn, exiting = false;
let pendingReferenceLink;

function queueReferenceLink(value) {
  const link = readDesktopReferenceLink(value);
  if (!link || exiting) return;
  pendingReferenceLink = link;
  if (window && !window.isDestroyed()) window.webContents.send("metis:reference-link");
}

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
      {id: "import-zotero", label: "Import Zotero Library…", enabled: local,
        click: () => window.webContents.send("metis:open-zotero-import")},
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
  const zoteroExecutable = app.isPackaged ? join(process.resourcesPath, "metis-zotero",
    process.platform === "win32" ? "metis-zotero.exe" : "metis-zotero") : undefined;
  runtime = await startDesktop({profile: app.getPath("userData"), binary, basedir: base,
    messages: process.env.METIS_MYSQL_MESSAGES || distribution.messages, credentialStore: systemCredentials(safeStorage), zoteroExecutable});
  if (exiting) return;
  window = new BrowserWindow({width: 1200, height: 820, minWidth: 600, show: false,
    webPreferences: {preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false}});
  window.webContents.setWindowOpenHandler(({url}) => {
    if (/^https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC[1-9]\d{0,11}\.[1-9]\d{0,5}\/$/.test(url)) {
      void shell.openExternal(url).catch(() => {});
    }
    return {action: "deny"};
  });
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
  ipcMain.handle("metis:take-reference-link", event => {
    verifyFrame(event);
    const link = pendingReferenceLink;
    pendingReferenceLink = undefined;
    return link;
  });
  ipcMain.handle("metis:connect-workspace", async (event, input) => {
    verifyFrame(event);
    if (exiting || archiveOperation || institutionalSignIn) throw new Error("Finish the current library operation first");
    const result = await runtime.connectWorkspace(input);
    installMenu();
    return result;
  });
  ipcMain.handle("metis:institutional-workspace", async (event, input) => {
    verifyFrame(event);
    if (exiting || archiveOperation || institutionalSignIn) throw new Error("Finish the current library operation first");
    const controller = new AbortController();
    institutionalSignIn = controller;
    try {
      const credentials = await signInWithInstitution(input, url => shell.openExternal(url), controller.signal);
      controller.signal.throwIfAborted();
      if (exiting || archiveOperation) throw new Error("Finish the current library operation first");
      const result = await runtime.connectWorkspace(credentials, controller.signal);
      installMenu();
      return result;
    } finally { institutionalSignIn = null; }
  });
  ipcMain.handle("metis:cancel-institutional-workspace", event => {
    verifyFrame(event);
    institutionalSignIn?.abort();
  });
  ipcMain.handle("metis:local-workspace", async event => {
    verifyFrame(event);
    if (exiting || archiveOperation || institutionalSignIn) throw new Error("Finish the current library operation first");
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
  function verifyZoteroFrame(event) {
    verifyFrame(event);
    if (exiting || archiveOperation) throw new Error("Finish the current library operation first");
    if (runtime.session().origin) throw new Error("Open the local library to import a Zotero profile.");
  }
  ipcMain.handle("metis:select-zotero-source", async event => {
    verifyZoteroFrame(event);
    const {filePaths: [path]} = await dialog.showOpenDialog(window, {title: "Choose a Zotero database copy",
      properties: ["openFile"], filters: [{name: "Zotero database", extensions: ["sqlite"]}]});
    if (path && !exiting) return runtime.selectZotero(path);
  });
  ipcMain.handle("metis:select-zotero-folder", async event => {
    verifyZoteroFrame(event);
    const {filePaths: [path]} = await dialog.showOpenDialog(window, {title: "Choose an attachment folder", properties: ["openDirectory"]});
    if (path && !exiting) return runtime.zoteroFolder(path);
  });
  ipcMain.handle("metis:import-zotero", (event, input) => {
    verifyZoteroFrame(event);
    return runtime.importZotero(input, scanned => {
      if (!exiting && !window.isDestroyed()) event.sender.send("metis:zotero-progress", scanned);
    });
  });
  ipcMain.handle("metis:cancel-zotero", event => {
    verifyFrame(event);
    runtime.cancelZotero();
  });
  await window.loadURL(runtime.url);
  installMenu();
  window.show();
}

const startupLink = process.argv.slice(1).find(value => readDesktopReferenceLink(value));
app.on("open-url", (event, url) => { event.preventDefault(); queueReferenceLink(url); });
if (!app.requestSingleInstanceLock({referenceLink: startupLink})) app.quit();
else {
  if (startupLink) queueReferenceLink(startupLink);
  app.on("second-instance", (_event, _argv, _directory, data) => {
    queueReferenceLink(data?.referenceLink);
    if (window && !window.isDestroyed()) { window.restore(); window.focus(); }
  });
  app.on("window-all-closed", () => app.quit());
  let shutdownComplete = false;
  app.on("before-quit", event => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (exiting) return;
    exiting = true;
    institutionalSignIn?.abort();
    Promise.resolve(startup).catch(() => {}).then(() => archiveOperation).then(() => runtime?.close()).then(() => {
      shutdownComplete = true;
      // Let Chromium close its windows and persist the shared library cache.
      app.quit();
    }, error => { console.error(error.message); app.exit(1); });
  });
  app.whenReady().then(() => {
    startup = openWindow();
    startup.catch(error => {
      dialog.showErrorBox("Metis could not open the library", error.message);
      app.quit();
    });
  });
}
