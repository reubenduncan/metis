import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from "node:fs/promises";
import {connect} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import mysql from "mysql2/promise";
import lockfile from "proper-lockfile";
import {api} from "../service/server.mjs";
import {backup, readArchiveManifest} from "../service/backup.mjs";
import {openLibrary} from "../service/library.mjs";
import {loadProfile} from "./profile.mjs";
import {hostedWorkspace} from "./hosted-workspace.mjs";
import {desktopResearchSettings} from "./research-settings.mjs";
import {zoteroImport} from "./zotero-import.mjs";
import {pendingLibraryRestore, recoverLibraryRestore, restoreDesktopLibrary} from "./library-transfer.mjs";

async function socketFor(home) {
  const tag = "metis-" + createHash("sha256").update(home).digest("hex").slice(0, 32);
  if (process.platform === "win32") return {server: tag, client: "\\\\.\\pipe\\" + tag};
  let dir = join(tmpdir(), tag);
  const limit = process.platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(join(dir, "mysql.sock")) > limit) dir = join("/tmp", tag);
  await mkdir(dir, {recursive: true, mode: 0o700});
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw new Error("Private socket directory unavailable");
  const socket = join(dir, "mysql.sock");
  return {server: socket, client: socket};
}

function connectWindowsPipe(path) {
  const pipe = connect(path);
  pipe.on("error", error => {
    // Windows reports a closed pipe as EPIPE. mysql2 handles an equivalent
    // connection reset during shutdown without treating it as a fatal error.
    if (error.code === "EPIPE") error.code = "ECONNRESET";
  });
  return pipe;
}

async function initialize(binary, common, home, settings, childOptions) {
  const data = join(home, "database");
  try { await access(data); return data; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const stage = await mkdtemp(join(home, ".initialize-"));
  try {
    const sql = join(stage, "bootstrap.sql");
    await writeFile(sql, [
      "ALTER USER 'root'@'localhost' IDENTIFIED BY '" + settings.admin + "';",
      "CREATE DATABASE metis CHARACTER SET utf8mb4;",
      "CREATE USER 'metis'@'localhost' IDENTIFIED BY '" + settings.password + "';",
      "GRANT ALL ON metis.* TO 'metis'@'localhost';"
    ].join("\n"), {flag: "wx", mode: 0o600});
    const path = join(stage, "database");
    const init = spawn(binary, [...common, "--initialize-insecure", "--datadir=" + path, "--init-file=" + sql], childOptions);
    const [code] = await once(init, "exit");
    if (code !== 0) throw new Error("MySQL initialization failed. See mysql.log in the profile.");
    await rename(path, data);
    return data;
  } finally { await rm(stage, {recursive: true, force: true}); }
}

export async function startDesktop({profile, binary, basedir, messages, port, credentialStore, zoteroExecutable}) {
  await mkdir(profile, {recursive: true, mode: 0o700});
  const home = await realpath(profile);
  const unlock = await lockfile.lock(home, {stale: 15000, update: 3000});
  const workspace = hostedWorkspace(home, credentialStore);
  const importer = zoteroImport(home, zoteroExecutable);
  let workspaceWarning;
  let db, server, daemon, daemonExit, adminOptions, owned = false, closed, transfer, restarting;
  function transferLibrary(work) {
    if (closed || transfer || restarting) throw new Error("Metis already has a library operation in progress");
    transfer = Promise.resolve().then(work).finally(() => { transfer = null; });
    return transfer;
  }
  async function stop() {
    try {
      workspace.close();
      if (server?.listening) await server.shutdown();
      if (db) await db.close();
    } finally {
      try {
        if (owned) {
          let admin;
          try {
            admin = await mysql.createConnection(adminOptions);
            await admin.query({sql: "SHUTDOWN", timeout: 5000});
          } catch (error) {
            if (!daemon && !["ECONNREFUSED", "ENOENT", "PROTOCOL_CONNECTION_LOST"].includes(error.code)) throw error;
          } finally { admin?.destroy(); }
          if (daemonExit) {
            const finished = await Promise.race([daemonExit.then(() => true), delay(10000, false, {ref: false})]);
            if (!finished) {
              if (!daemon.kill() && daemon.exitCode === null && daemon.signalCode === null) throw new Error("Private MySQL could not be stopped");
              await daemonExit;
            }
          }
        }
      } finally { await unlock(); }
    }
  }
  try {
    const settings = await loadProfile(home, credentialStore);
    const research = await desktopResearchSettings(home, credentialStore);
    try { await workspace.resume(); }
    catch { workspaceWarning = "Metis could not reopen the saved shared library. Connect again to resume syncing."; }
    const socket = await socketFor(home);
    const common = ["--no-defaults", "--secure-file-priv=NULL", "--log-error=" + join(home, "mysql.log")];
    if (basedir) common.push("--basedir=" + resolve(basedir));
    if (messages) common.push("--lc-messages-dir=" + resolve(messages));
    const env = {...process.env};
    if (basedir && process.platform === "linux") {
      env.LD_LIBRARY_PATH = [join(basedir, "lib64"), join(basedir, "lib"), env.LD_LIBRARY_PATH].filter(Boolean).join(":");
    }
    const childOptions = {stdio: "ignore", windowsHide: true, env};
    const data = await initialize(binary, common, home, settings, childOptions);
    const namedPipe = process.platform === "win32";
    // mysql2 treats socketPath as a secure Unix socket. A Windows named pipe
    // needs RSA authentication, so supply the pipe as a stream and pin its key.
    const transport = namedPipe ? {stream: () => connectWindowsPipe(socket.client)} : {socketPath: socket.client};
    const options = {user: "metis", password: settings.password, database: "metis", ...transport};
    async function running() {
      let session;
      try {
        if (namedPipe && !options.serverPublicKey) {
          options.serverPublicKey = await readFile(join(data, "public_key.pem"), "utf8");
        }
        session = await mysql.createConnection({...options, connectTimeout: 1000});
        const [[row]] = await session.query("SELECT @@datadir AS directory");
        if (await realpath(row.directory) !== data) throw new Error("MySQL data directory does not match this profile");
        return true;
      } catch (error) {
        if (["ENOENT", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "PROTOCOL_CONNECTION_LOST"].includes(error.code)) return false;
        throw error;
      } finally { if (session) await session.end(); }
    }

    // Reuse the profile's authenticated private daemon after an app process crash.
    if (!(await running())) {
      const args = [...common, "--datadir=" + data, "--socket=" + socket.server, "--skip-networking",
        "--mysqlx=OFF", "--skip-log-bin", "--innodb-buffer-pool-size=64M", "--innodb-redo-log-capacity=64M",
        "--pid-file=" + join(home, "mysql.pid")];
      // Keep the server itself under this process's supervision on Windows.
      if (namedPipe) args.push("--named-pipe", "--no-monitor");
      daemon = spawn(binary, args, childOptions);
      daemonExit = once(daemon, "exit");
      // Observe spawn failure immediately, including while readiness is being polled.
      let failure;
      daemonExit.then(([code]) => { failure = new Error("Private MySQL exited (" + code + "). See mysql.log."); },
        error => { failure = error; });
      const deadline = Date.now() + 90000;
      while (!(await running())) {
        if (failure) throw failure;
        if (Date.now() >= deadline) throw new Error("Private MySQL startup timed out");
        await delay(100);
      }
    }
    adminOptions = {...options, user: "root", password: settings.admin, connectTimeout: 1000};
    owned = true;
    const connection = {mysql: options};
    const library = await recoverLibraryRestore(connection, home, settings);
    const blobs = join(home, "blobs");
    db = await openLibrary(connection, library);
    async function listen(localPort) {
      server = api(db, library, settings.token, blobs, research.provider, undefined, workspace);
      server.listen(localPort, "127.0.0.1");
      await once(server, "listening");
      return server.address().port;
    }
    const localPort = await listen(port ?? settings.port ?? 0);
    await settings.savePort(localPort);
    const url = "http://127.0.0.1:" + localPort;
    function forLocal(work) {
      return transferLibrary(() => {
        if (workspace.session) throw new Error("Open the local library to import a Zotero profile.");
        return work();
      });
    }
    return {
      library, token: settings.token, url,
      session: () => ({...(workspace.session ?? {library, token: settings.token}), warning: workspaceWarning}),
      connectWorkspace: (input, signal) => transferLibrary(async () => {
        const remembered = await workspace.connect(input, signal);
        workspaceWarning = input.remember && !remembered ? "The connection will expire when you quit Metis. Unlock your system credential store to remember it." : undefined;
        return {remembered};
      }),
      useLocalWorkspace: () => transferLibrary(async () => { await workspace.useLocal(); workspaceWarning = undefined; }),
      researchSettings() {
        if (workspace.session) throw new Error("Open the local library to change its research provider.");
        return research.view();
      },
      saveResearchSettings: input => transferLibrary(() => {
        if (workspace.session) throw new Error("Open the local library to change its research provider.");
        return research.save(input);
      }),
      selectZotero: path => forLocal(() => importer.select(path)),
      zoteroFolder: path => forLocal(() => importer.folder(path)),
      importZotero: (input, progress) => forLocal(() => importer.run(input, library, settings.token, url, progress)),
      cancelZotero: () => importer.cancel(),
      backup: directory => transferLibrary(() => backup(connection, library, blobs, directory)),
      restore: directory => transferLibrary(async () => {
        const manifest = await readArchiveManifest(directory);
        await server.shutdown();
        try { await restoreDesktopLibrary(connection, home, library, directory, manifest.scope); }
        catch (error) {
          if (await pendingLibraryRestore(home)) {
            restarting = true;
            throw new Error("Restart Metis to check whether the library restore finished", {cause: error});
          }
          await listen(localPort);
          throw error;
        }
        restarting = true;
      }),
      close: () => closed ??= Promise.resolve().then(() => { importer.cancel(); return transfer; }).catch(() => {}).then(stop)
    };
  } catch (error) {
    if (!owned && daemon?.pid && daemon.exitCode === null) {
      daemon.kill();
      await daemonExit.catch(() => {});
    }
    await stop();
    throw error;
  }
}
